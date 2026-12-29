import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accountIdOf, accountObjectName, parseAccountId } from "../src/accounts.js";
import { PROBE_CRON } from "../src/probes.js";
import { NICOLE_SLACK_MENTION } from "../src/slack-feedback.js";
import { d1NudgeVariant } from "../src/nudge.js";
import { FREE_PLAN_DEFAULTS } from "../src/free-plan.js";
import { signatureHeader } from "../src/stripe.js";
import { createService, type Service } from "./harness.js";
import { buy, DL, FakeStripe, PAID_VARS, PRICES, WEBHOOK_SECRET, type SessionResponse } from "./paid-fixtures.js";

/**
 * ENG-1054: #support lines to Nicole about a new paid subscription: one when it is claimed and
 * one at 24h when the account still has 0 requests. Paid accounts get no tips_d0 and no nudge_d1.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 9); // Tue 1 Dec 2026, 09:00 UTC
const SUPPORT = "https://hooks.slack.com/services/T000/B000/support";
const VARS = {
  ...PAID_VARS,
  PAID_PLANS: "true",
  RESEND_API_KEY: "re_test_key",
  ONBOARDING_TIPS: "true",
  ONBOARDING_NUDGE_D1: "true",
  SPEED_PROBES: "false",
  SUPPORT_WEBHOOK_URL: SUPPORT,
};

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...VARS, ...vars }, { userEmail: true });
  service.clock.now = NOW;
  return service;
}

/** A Free plan account on dl.new, made at `at` (the paid sign-up's account numbers, from 2^50). */
async function freeAccount(s: Service, githubId: number, email: string, at: number): Promise<number> {
  const { account } = (await s.directory().startFreePlan({ githubId, login: `gh${githubId}`, email, emailNorm: email, config: FREE_PLAN_DEFAULTS, now: at })) as { account: number };
  const person = (s.namespaces.ACCOUNT as any).getByName(accountObjectName(account));
  await person.activate({ githubId: account, login: "acct", isAdmin: false, now: at });
  await person.startFreePlan(at);
  return account;
}

/** A fresh account made at `at` whose d1 arm is "treatment" (the account number is random, so try a few). */
async function freeAccountWithD1Treatment(s: Service, baseId: number, at: number): Promise<{ account: number; email: string }> {
  for (let i = 0; i < 60; i++) {
    const id = baseId + i;
    const email = `nudge${id}@example.com`;
    const account = await freeAccount(s, id, email, at);
    if ((await d1NudgeVariant(account)) === "treatment") return { account, email };
    // Leave the account out of every candidate window so only the chosen account is due.
    s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("UPDATE people SET admitted_at = ? WHERE github_id = ?").run(at - 10 * DAY, account);
  }
  throw new Error("no treatment account in 60 tries");
}

/** The 6-digit code in the last Resend email sent to `to`. */
function codeFromResend(s: Service, to: string): string {
  const message = [...s.calls.resend].reverse().find((entry) => (entry.body.to as string[])[0] === to);
  assert.ok(message, `no Resend email to ${to}`);
  const match = /\b(\d{6})\b/.exec(String(message.body.text));
  assert.ok(match, String(message.body.text));
  return match[1]!;
}

/** A paid dl.new account (Plus unless said), made at `at` through pay then the account step. */
async function paidAccount(s: Service, email: string, at: number, plan: "starter" | "plus" | "max" = "plus"): Promise<{ account: number; sessionId: string }> {
  const stripe = new FakeStripe(s);
  s.clock.now = at;
  const session = await buy(s, stripe, plan, email);
  const start = await s.request("POST", "/web/auth/email/start", { body: { email, sessionId: session.id }, headers: DL });
  assert.equal(start.status, 200, await start.clone().text());
  const verify = await s.request("POST", "/web/auth/email/verify", { body: { email, code: codeFromResend(s, email), sessionId: session.id }, headers: DL });
  assert.equal(verify.status, 200, await verify.clone().text());
  const signedIn = (await verify.json()) as SessionResponse;
  await s.settle();
  return { account: parseAccountId(signedIn.account.accountId)!, sessionId: session.id };
}

/** The 10-minute tick. */
async function tick(s: Service, at: number): Promise<void> {
  s.clock.now = at;
  await (s.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: at }, s.env as never);
}

function supportPosts(s: Service): string[] {
  return s.calls.webhooks.filter((call) => call.url === SUPPORT).map((call) => String(call.body.text ?? ""));
}

function tipsSent(s: Service): Array<{ body: Record<string, unknown>; headers: Record<string, string> }> {
  return s.calls.resend.filter((call) => call.body.subject === "getting the most out of dl");
}

function nudgeSent(s: Service): Array<{ body: Record<string, unknown>; headers: Record<string, string> }> {
  return s.calls.resend.filter((call) => {
    const tags = call.body.tags as Array<{ name: string; value: string }> | undefined;
    return tags?.some((tag) => tag.name === "kind" && tag.value === "nudge_d1") === true;
  });
}

/** POSTs a signed Stripe event. */
async function send(service: Service, type: string, object: Record<string, unknown>, id: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const created = Math.floor(service.clock.now / 1000);
  const body = JSON.stringify({ id, object: "event", type, created, data: { object } });
  const response = await service.request("POST", "/v1/billing/webhook", { body, headers: { "stripe-signature": await signatureHeader(WEBHOOK_SECRET, created, body) } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** A dl.new Plus invoice; override any field. */
function invoice(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "in_1",
    customer: "cus_1",
    currency: "usd",
    amount_paid: 2000,
    total: 2000,
    billing_reason: "subscription_cycle",
    lines: { data: [{ price: { id: PRICES.plus } }] },
    parent: { subscription_details: { subscription: "sub_1", metadata: {} } },
    ...extra,
  };
}

describe("support notices for new paid subs (ENG-1054)", () => {
  it("posts one #support line with acct id and plan on a new paid sub, never an email, once per Checkout", async () => {
    const s = await world();
    const { account, sessionId } = await paidAccount(s, "plus@example.com", NOW, "plus");
    await s.settle();
    const posts = supportPosts(s);
    assert.equal(posts.length, 1);
    const text = posts[0]!;
    assert.ok(text.includes(NICOLE_SLACK_MENTION), text);
    assert.ok(text.includes(accountIdOf(account)), text);
    assert.ok(text.includes("dl.new Plus"), text);
    assert.ok(!text.includes("plus@example.com"), text);
    assert.ok(!text.includes("@example.com"), text);
    assert.ok(!text.includes("\n"), text);

    const start = await s.request("POST", "/web/auth/email/start", { body: { email: "plus@example.com", sessionId }, headers: DL });
    assert.equal(start.status, 200, await start.clone().text());
    const verify = await s.request("POST", "/web/auth/email/verify", { body: { email: "plus@example.com", code: codeFromResend(s, "plus@example.com"), sessionId }, headers: DL });
    assert.equal(verify.status, 200, await verify.clone().text());
    await s.settle();
    assert.equal(supportPosts(s).length, 1);
  });

  it("skips tips_d0 for a paid account at send time, while a free account still gets it", async () => {
    // ONBOARDING_NUDGE_D1 off so a zero-request free account is a tips_d0 candidate (with it on,
    // tipsCandidates only returns accounts that already made a first request).
    const s = await world({ ONBOARDING_NUDGE_D1: "false" });
    await freeAccount(s, 901, "free@example.com", NOW);
    await paidAccount(s, "paid@example.com", NOW, "plus");
    await s.settle();
    await tick(s, NOW + 2 * HOUR);
    const sent = tipsSent(s);
    assert.equal(sent.length, 1);
    assert.equal((sent[0]!.body.to as string[])[0], "free@example.com");
    assert.ok(sent.every((call) => (call.body.to as string[])[0] !== "paid@example.com"));
  });

  it("posts the 24h follow-up line when a new paid account has 0 requests, and sends it no nudge_d1", async () => {
    const s = await world();
    const { account } = await paidAccount(s, "quiet@example.com", NOW, "plus");
    await s.settle();
    assert.equal(supportPosts(s).length, 1);
    await tick(s, NOW + 24 * HOUR);
    const posts = supportPosts(s);
    assert.equal(posts.length, 2);
    const second = posts[1]!;
    assert.ok(second.includes(NICOLE_SLACK_MENTION), second);
    assert.ok(second.includes(accountIdOf(account)), second);
    assert.ok(second.includes("dl.new Plus"), second);
    assert.ok(!second.includes("quiet@example.com"), second);
    assert.equal(nudgeSent(s).length, 0);
    const rows = [...s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT * FROM user_emails WHERE kind = 'nudge_d1' AND github_id = ?").all(account)];
    assert.equal(rows.length, 0);
    await tick(s, NOW + 24 * HOUR + 10 * 60_000);
    assert.equal(supportPosts(s).length, 2);
  });

  it("no second line for a paid account that made a request; a free zero-request account still gets nudge_d1", async () => {
    const s = await world();
    const paid = await paidAccount(s, "active@example.com", NOW, "plus");
    const free = await freeAccountWithD1Treatment(s, 3100, NOW);
    await s.directory().recordRequest({
      githubId: paid.account,
      isAdmin: false,
      at: NOW + 5 * 60_000,
      model: "deepseek/deepseek-v4.1-flash-1214",
      promptTokens: 100,
      completionTokens: 10,
      cachedTokens: 0,
      chargedTokens: 110,
      costUsd: 0.001,
      status: "ok",
      latencyMs: 10,
    });
    await s.settle();
    await tick(s, NOW + DAY);
    assert.equal(supportPosts(s).length, 1);
    const nudges = nudgeSent(s);
    assert.equal(nudges.length, 1);
    assert.ok((nudges[0]!.body.to as string[]).includes(free.email));
  });

  it("a renewal invoice and a top-up post nothing to #support", async () => {
    const s = await world();
    const renew = await send(s, "invoice.paid", invoice({ billing_reason: "subscription_cycle" }), "evt_renew");
    assert.equal(renew.status, 200);
    const topup = await send(
      s,
      "checkout.session.completed",
      { id: "cs_topup_1", mode: "payment", payment_status: "paid", metadata: { product: "topup" }, amount_subtotal: 500, amount_total: 500, currency: "usd", customer: "cus_1" },
      "evt_topup",
    );
    assert.equal(topup.status, 200);
    assert.equal(supportPosts(s).length, 0);
  });

  it("does nothing without SUPPORT_WEBHOOK_URL", async () => {
    const s = await world({ SUPPORT_WEBHOOK_URL: "" });
    await paidAccount(s, "nohook@example.com", NOW, "plus");
    await s.settle();
    assert.equal(s.calls.webhooks.filter((call) => String(call.url).includes("support")).length, 0);
  });
});
