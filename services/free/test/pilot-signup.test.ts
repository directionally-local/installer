import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, errorCode, luminalUsage, type Service } from "./harness.js";
import { DL, emailSignIn, PAID_VARS, PAGE_STATE, type SessionResponse, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { FakeGoogle, GOOGLE_VARS, googleRoundTrip } from "./google-fixtures.js";
import { FREE_PLAN_DEFAULTS, freePlanSeatReserveUsd } from "../src/free-plan.js";

/**
 * The invite-only pilot sign-up (PILOT_SIGNUP + PILOT_EMAILS): a listed verified address signs in
 * with Google or an email one-time code and gets a normal dl.new Free account, with no plan
 * picker, card or Stripe. Everyone else keeps the pending "pick a plan" sign-in.
 */

const PILOT = { PILOT_SIGNUP: "1", PILOT_EMAILS: "ana@example.com" };

async function world(vars: Record<string, string> = PILOT): Promise<{ service: Service; google: FakeGoogle }> {
  const service = await createService({ ...PAID_VARS, ...GOOGLE_VARS, ...vars }, { userEmail: true });
  return { service, google: await FakeGoogle.create(service) };
}

async function session(service: Service, fragment: string): Promise<Response> {
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/google/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
}

const ANA = { sub: "110169484474386276334", email: "ana@example.com", name: "Ana Example" };

function accountNumber(body: SessionResponse): number {
  return Number.parseInt(body.account.accountId.slice(5), 36);
}

describe("pilot sign-up", () => {
  it("makes a Free account for a listed Google sign-in, with no plan picker or card", async () => {
    const { service, google } = await world();
    const response = await session(service, await googleRoundTrip(service, google, ANA));
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    assert.equal(body.created, true);
    assert.equal(body.claimed, null);
    const account = accountNumber(body);
    assert.ok(account >= 2 ** 50, `account ${account} is a dl.new account number`);
    assert.equal(body.account.plan, null);
    assert.equal(body.account.freePlan.plan, "free");
    assert.deepEqual((await service.directory().identities(account)).map((row: any) => [row.kind, row.subject]), [
      ["google", ANA.sub],
      ["email", "ana@example.com"],
    ]);
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 1);
  });

  it("signs the same Google subject back into the same account, creating no second one", async () => {
    const { service, google } = await world();
    const first = (await (await session(service, await googleRoundTrip(service, google, ANA))).json()) as SessionResponse;
    const again = (await (await session(service, await googleRoundTrip(service, google, ANA))).json()) as SessionResponse;
    assert.equal(again.created, false);
    assert.equal(again.account.accountId, first.account.accountId);
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 1);
  });

  it("makes a Free account for a listed email one-time-code sign-in", async () => {
    const { service } = await world();
    const body = await emailSignIn(service, "ana@example.com");
    assert.equal(body.created, true);
    const account = accountNumber(body);
    assert.ok(account >= 2 ** 50);
    assert.equal(body.account.freePlan.plan, "free");
    assert.deepEqual((await service.directory().identities(account)).map((row: any) => [row.kind, row.subject]), [["email", "ana@example.com"]]);
  });

  it("refuses an address that isn't listed, creating no account", async () => {
    const { service, google } = await world();
    const response = await session(service, await googleRoundTrip(service, google, { sub: "200", email: "nobody@example.com" }));
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), "no_account");
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 0);
  });

  it("refuses even a listed address while the flag is off", async () => {
    const { service, google } = await world({ PILOT_EMAILS: "ana@example.com" });
    const response = await session(service, await googleRoundTrip(service, google, ANA));
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), "no_account");
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 0);
  });

  it("matches an @domain entry against an address at that domain", async () => {
    const { service, google } = await world({ PILOT_SIGNUP: "1", PILOT_EMAILS: "@example.com" });
    const response = await session(service, await googleRoundTrip(service, google, { sub: "300", email: "someone@example.com" }));
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    assert.equal(body.created, true);
    assert.equal(body.account.freePlan.plan, "free");
  });

  it("matches a listed address with a +tag or Gmail dots", async () => {
    const { service, google } = await world({ PILOT_SIGNUP: "1", PILOT_EMAILS: "ana+tag@example.com" });
    const response = await session(service, await googleRoundTrip(service, google, ANA));
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    assert.equal(body.created, true);
    assert.equal(body.account.freePlan.plan, "free");
  });

  it("links an email-code sign-in to the account a Google pilot sign-up made, not a second one", async () => {
    const { service, google } = await world();
    const first = (await (await session(service, await googleRoundTrip(service, google, ANA))).json()) as SessionResponse;
    const second = await emailSignIn(service, "ana@example.com");
    assert.equal(second.created, false);
    assert.equal(second.account.accountId, first.account.accountId);
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 1);
  });

  it("links a Google sign-in to the account an email pilot sign-up made, not a second one", async () => {
    const { service, google } = await world();
    const first = await emailSignIn(service, "ana@example.com");
    const second = (await (await session(service, await googleRoundTrip(service, google, ANA))).json()) as SessionResponse;
    assert.equal(second.created, false);
    assert.equal(second.account.accountId, first.account.accountId);
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 1);
  });

  it("does not sign a Google pilot sign-in into an account that only pre-bound the address", async () => {
    const { service, google } = await world();
    // An ordinary account claims the listed (but unverified) address as its contact email, as
    // POST /web/email lets any plausible unused address do. That is no proof of ownership and no
    // email identity, so the Google sign-in must not land on it.
    await service.signIn({ id: 600, login: "squatter" });
    assert.equal(await service.directory().setEmail(600, "ana@example.com", false, service.clock.now), true);
    assert.equal(await service.directory().resolveIdentity("email", "ana@example.com", service.clock.now), undefined);
    const before = (await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts;
    const response = await session(service, await googleRoundTrip(service, google, ANA));
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    const account = accountNumber(body);
    assert.notEqual(account, 600);
    assert.equal(body.created, true);
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, before + 1);
    // The squatter's account was left alone: no Google identity was linked to it.
    assert.ok(!(await service.directory().identities(600)).some((row: any) => row.kind === "google"));
    assert.ok((await service.directory().identities(account)).some((row: any) => row.kind === "google"));
  });

  it("refuses a listed pilot sign-up while the Free pool is full: no account, the 402 copy (ENG-983, ENG-984)", async () => {
    // ENG-984: the pool is reserved at issuance, one seat per Free account, priced at the worst
    // eligible DeepSeek upstream. A cap of 1.5 seats admits the first account and refuses the
    // second (2 seats) before any row is made.
    const oneSeat = String(freePlanSeatReserveUsd(FREE_PLAN_DEFAULTS) * 1.5);
    const { service, google } = await world({ PILOT_SIGNUP: "1", PILOT_EMAILS: "ana@example.com, bo@example.com", FREE_PLAN: "on", FREE_PLAN_WEEKLY_USD_CAP: oneSeat });
    const first = await emailSignIn(service, "ana@example.com");
    assert.equal(first.created, true);
    const before = (await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts;
    assert.equal(before, 1);
    // A second listed address (Google pilot) is refused, no account row, the same copy as the 402.
    const response = await session(service, await googleRoundTrip(service, google, { sub: "500", email: "bo@example.com" }));
    assert.equal(response.status, 403, await response.clone().text());
    const error = ((await response.json()) as any).error;
    assert.equal(error.code, "free_plan_unavailable");
    assert.equal(error.reason, "capacity_full");
    assert.match(error.message, /^Free capacity is full this week\. It opens again Mon 00:00 UTC\. Upgrade at https:\/\/dl\.new/);
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, before, "no new Free account");
  });

  it("signs an existing pilot account in with a new listed identity even when no seat fits (ENG-984)", async () => {
    // One seat exactly: after the email sign-up the pool is full for NEW accounts.
    const oneSeat = String(freePlanSeatReserveUsd(FREE_PLAN_DEFAULTS) * 1.5);
    const { service, google } = await world({ PILOT_SIGNUP: "1", PILOT_EMAILS: "ana@example.com", FREE_PLAN: "on", FREE_PLAN_WEEKLY_USD_CAP: oneSeat });
    const first = await emailSignIn(service, "ana@example.com");
    assert.equal(first.created, true);
    const account = accountNumber(first);
    // The same person signs in with Google: a new listed identity whose email already maps to
    // their account -> linked, never 403 capacity_full for a seat they already hold.
    const second = await session(service, await googleRoundTrip(service, google, ANA));
    assert.equal(second.status, 200, await second.clone().text());
    const body = (await second.json()) as SessionResponse;
    assert.equal(body.created, false);
    assert.equal(accountNumber(body), account);
    assert.ok((await service.directory().identities(account)).some((row: any) => row.kind === "google"));
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 1);
  });

  it("refuses a blocked address even when it is listed, creating no account", async () => {
    const { service, google } = await world({ ...PILOT, BLOCKED_EMAILS: "ana@example.com" });
    const response = await session(service, await googleRoundTrip(service, google, ANA));
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), "no_account");
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 0);
  });

  it("refuses a disposable address even when it is listed, creating no account", async () => {
    const { service, google } = await world({ PILOT_SIGNUP: "1", PILOT_EMAILS: "temp@mailinator.com" });
    const response = await session(service, await googleRoundTrip(service, google, { sub: "400", email: "temp@mailinator.com" }));
    assert.equal(response.status, 403);
    assert.equal(await errorCode(response), "no_account");
    assert.equal((await service.directory().freePlanWeek(service.clock.now, FREE_PLAN_DEFAULTS)).accounts, 0);
  });
});
