import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode, type Service } from "./harness.js";
import { buy, DL, FakeStripe, githubRoundTrip, PAGE_STATE, PAID_VARS, webhook, type SessionResponse, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";
import { PROBE_CRON } from "../src/probes.js";

/**
 * ENG-675: a visitor who pays on Stripe Checkout and drops off still gets a working account.
 * Claim emails and sign-in codes go through Resend when it is configured, a failed claim email
 * is recorded and retried by the 10-minute backstop, and a verified sign-in finds the paid
 * Checkout bought with its email.
 */

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, RESEND_API_KEY: "re_test_key", ...vars }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

/** The 6-digit code in the last Resend email sent to `to`. */
function codeFromResend(service: Service, to: string): string {
  const message = [...service.calls.resend].reverse().find((entry) => (entry.body.to as string[])[0] === to);
  assert.ok(message, `no Resend email to ${to}`);
  const match = /\b(\d{6})\b/.exec(String(message.body.text));
  assert.ok(match, String(message.body.text));
  return match[1]!;
}

/** The 10-minute tick. */
async function tick(service: Service): Promise<void> {
  await (service.handler as unknown as { scheduled(c: { cron: string; scheduledTime: number }, e: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: service.clock.now }, service.env as never);
}

describe("ENG-675: paid Checkout drop-offs", () => {
  it("a paid Checkout nobody claims emails the customer through Resend", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "lite", "late@example.com");
    const object = stripe.sessionObject(session, false);
    const first = await webhook(service, "checkout.session.completed", object, "evt_claim_1");
    assert.equal(first.status, 200);
    assert.equal(first.body.outcome, "plan_unclaimed");
    assert.equal(service.calls.resend.length, 1);
    const sent = service.calls.resend[0]!;
    assert.deepEqual(sent.body.to, ["late@example.com"]);
    assert.equal(sent.body.subject, "Finish setting up dl.new");
    assert.ok(String(sent.body.text).includes(`/account?session_id=${session.id}`));
    assert.equal(service.calls.userEmail.length, 0);
    // A redelivery under another event id doesn't send it again.
    await webhook(service, "checkout.session.completed", object, "evt_claim_2");
    assert.equal(service.calls.resend.length, 1);
  });

  it("a failed claim email is retried by the 10-minute backstop, once a day", async () => {
    const { service, stripe } = await world();
    service.setResend(() => new Response("{}", { status: 403 }));
    const session = await buy(service, stripe, "lite", "retry@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_retry_1");
    assert.equal(service.calls.resend.length, 1);
    service.setResend(() => Response.json({ id: "ok" }));
    // Not due until a day after the failure.
    await tick(service);
    assert.equal(service.calls.resend.length, 1);
    service.clock.now += 86_400_000;
    await tick(service);
    assert.equal(service.calls.resend.length, 2);
    // Once sent, the backfill leaves it alone.
    await tick(service);
    assert.equal(service.calls.resend.length, 2);
    service.clock.now += 86_400_000;
    await tick(service);
    assert.equal(service.calls.resend.length, 2);
  });

  it("the sign-in code still goes out for an address with a paid record", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "lite", "solo@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_solo_1");
    const start = await service.request("POST", "/web/auth/email/start", { body: { email: "solo@example.com" }, headers: DL });
    assert.equal(start.status, 200, await start.clone().text());
    const sent = service.calls.resend.at(-1)!;
    assert.deepEqual(sent.body.to, ["solo@example.com"]);
    // The plain code email, not the new-address "pick a plan" welcome.
    assert.equal(sent.body.subject, "Your dl.new code");
    assert.match(String(sent.body.text), /Your dl\.new sign-in code:/);
    assert.doesNotMatch(String(sent.body.text), /pick a plan/i);
    assert.equal(service.calls.userEmail.length, 0);
  });

  it("a verified email sign-in claims the Checkout bought with that address", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "lite", "dropout@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_dropout_1");
    const start = await service.request("POST", "/web/auth/email/start", { body: { email: "dropout@example.com" }, headers: DL });
    assert.equal(start.status, 200, await start.clone().text());
    const verify = await service.request("POST", "/web/auth/email/verify", { body: { email: "dropout@example.com", code: codeFromResend(service, "dropout@example.com") }, headers: DL });
    assert.equal(verify.status, 200, await verify.clone().text());
    const signedIn = (await verify.json()) as SessionResponse;
    assert.deepEqual(signedIn.claimed, { plan: "lite", sessionId: session.id });
    assert.equal(signedIn.account.plan.id, "lite");
    const claimed = (await (await service.request("GET", "/admin/paid/checkouts?status=claimed", { headers: { cookie: await adminCookie(service) } })).json()) as { checkouts: Array<Record<string, unknown>> };
    assert.equal(claimed.checkouts.length, 1);
    assert.equal(claimed.checkouts[0]!.sessionId, session.id);
    assert.equal(parseAccountId(String(claimed.checkouts[0]!.claimedBy)), parseAccountId(signedIn.account.accountId));
    // A fresh address with no Checkout still gets 403 no_account.
    const freshStart = await service.request("POST", "/web/auth/email/start", { body: { email: "fresh@example.com" }, headers: DL });
    assert.equal(freshStart.status, 200, await freshStart.clone().text());
    const freshVerify = await service.request("POST", "/web/auth/email/verify", { body: { email: "fresh@example.com", code: codeFromResend(service, "fresh@example.com") }, headers: DL });
    assert.equal(freshVerify.status, 403);
    assert.equal(await errorCode(freshVerify), "no_account");
  });

  it("a GitHub sign-in with the buyer's verified email claims it too", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "plus", "ghbuyer@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_ghbuyer_1");
    const fragment = await githubRoundTrip(service, { id: 9101, login: "ghbuyer", email: "ghbuyer@example.com" }, "https://dl.new/signin");
    assert.match(fragment, /^signin=/);
    const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as SessionResponse;
    assert.equal(body.claimed?.plan, "plus");
    assert.equal(body.claimed?.sessionId, session.id);
    assert.equal(body.account.plan.id, "plus");
  });

  it("an email sign-in does not claim another address's Checkout", async () => {
    const { service, stripe } = await world();
    const session = await buy(service, stripe, "lite", "payer@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_payer_1");
    const start = await service.request("POST", "/web/auth/email/start", { body: { email: "other@example.com" }, headers: DL });
    assert.equal(start.status, 200, await start.clone().text());
    const verify = await service.request("POST", "/web/auth/email/verify", { body: { email: "other@example.com", code: codeFromResend(service, "other@example.com") }, headers: DL });
    assert.equal(verify.status, 403);
    assert.equal(await errorCode(verify), "no_account");
    const unclaimed = (await (await service.request("GET", "/admin/paid/checkouts", { headers: { cookie: await adminCookie(service) } })).json()) as { checkouts: Array<Record<string, unknown>> };
    assert.equal(unclaimed.checkouts.length, 1);
    assert.equal(unclaimed.checkouts[0]!.sessionId, session.id);
    assert.equal(unclaimed.checkouts[0]!.claimedBy, null);
  });

  it("a failing claim email stops at the end of the 7-day claim window", async () => {
    const { service, stripe } = await world();
    service.setResend(() => new Response("{}", { status: 403 }));
    const session = await buy(service, stripe, "lite", "week@example.com");
    const paidAt = service.clock.now;
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_week_1");
    assert.equal(service.calls.resend.length, 1);
    // One retry per day inside the window: days 1 through 7 (paid_at + 7 days is still claimable).
    for (let day = 1; day <= 7; day++) {
      service.clock.now = paidAt + day * 86_400_000;
      await tick(service);
      assert.equal(service.calls.resend.length, 1 + day, `day ${day}`);
    }
    // Day 8 is past the window: the backfill does nothing, even with email working again.
    service.setResend(() => Response.json({ id: "ok" }));
    service.clock.now = paidAt + 8 * 86_400_000;
    await tick(service);
    assert.equal(service.calls.resend.length, 8);
    service.clock.now = paidAt + 9 * 86_400_000;
    await tick(service);
    assert.equal(service.calls.resend.length, 8);
  });

  it("a Checkout already claimed by an account is never re-sent by the backfill", async () => {
    const { service, stripe } = await world();
    service.setResend(() => new Response("{}", { status: 403 }));
    const session = await buy(service, stripe, "lite", "claimed@example.com");
    await webhook(service, "checkout.session.completed", stripe.sessionObject(session, false), "evt_claimed_1");
    assert.equal(service.calls.resend.length, 1);
    // The customer signs in with that verified email, which claims the Checkout.
    service.setResend(() => Response.json({ id: "ok" }));
    const start = await service.request("POST", "/web/auth/email/start", { body: { email: "claimed@example.com" }, headers: DL });
    assert.equal(start.status, 200, await start.clone().text());
    const verify = await service.request("POST", "/web/auth/email/verify", { body: { email: "claimed@example.com", code: codeFromResend(service, "claimed@example.com") }, headers: DL });
    assert.equal(verify.status, 200, await verify.clone().text());
    const signedIn = (await verify.json()) as SessionResponse;
    assert.deepEqual(signedIn.claimed, { plan: "lite", sessionId: session.id });
    // The failure is past its retry delay, but the Checkout is claimed: no "Finish setting up" email.
    const before = service.calls.resend.length;
    service.clock.now += 86_400_000;
    await tick(service);
    assert.equal(service.calls.resend.length, before);
    assert.equal(service.calls.resend.filter((entry) => entry.body.subject === "Finish setting up dl.new").length, 1);
  });
});
