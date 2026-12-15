import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accountObjectName, parseAccountId } from "../src/accounts.js";
import { readFreeConfig } from "../src/config.js";
import { PROBE_CRON } from "../src/probes.js";
import { userEmailRoute, userEmailRoutes } from "../src/user-email-send.js";
import { tipsPlanLine } from "../src/user-emails.js";
import { ADMIN_ID, createService, type Service } from "./harness.js";
import { buy, DL, FakeStripe, PAID_VARS, type SessionResponse } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

/**
 * tips_d0, Nicole's day-0 tips email (user-emails.ts, user-email-send.ts): from the 10-minute
 * tick to dl.new accounts made 60 to 240 minutes ago, once per person, with the plan line of the
 * plan the account is on at send time. From nicole.l@directionallylocal.com (reply there too),
 * through Resend when it is set. Off until the `onboardingTips` runtime setting is on.
 */

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 1, 9); // Tue 1 Dec 2026, 09:00 UTC
const VARS = { ...PAID_VARS, PAID_PLANS: "true", RESEND_API_KEY: "re_test_key", ONBOARDING_TIPS: "true", SPEED_PROBES: "false" };

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...VARS, ...vars }, { userEmail: true });
  service.clock.now = NOW;
  return service;
}

/** A Free plan account on dl.new, made at `at` (the paid sign-up's account numbers, from 2^50). */
async function freeAccount(s: Service, githubId: number, email: string, at: number): Promise<number> {
  const { account } = (await s.directory().startFreePlan({ githubId, login: `gh${githubId}`, email, emailNorm: email, now: at })) as { account: number };
  const person = (s.namespaces.ACCOUNT as any).getByName(accountObjectName(account));
  await person.activate({ githubId: account, login: "acct", isAdmin: false, now: at });
  await person.startFreePlan(at);
  return account;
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
async function paidAccount(s: Service, email: string, at: number, plan: "starter" | "plus" | "max" = "plus"): Promise<number> {
  const stripe = new FakeStripe(s);
  s.clock.now = at;
  const session = await buy(s, stripe, plan, email);
  const start = await s.request("POST", "/web/auth/email/start", { body: { email, sessionId: session.id }, headers: DL });
  assert.equal(start.status, 200, await start.clone().text());
  const verify = await s.request("POST", "/web/auth/email/verify", { body: { email, code: codeFromResend(s, email), sessionId: session.id }, headers: DL });
  assert.equal(verify.status, 200, await verify.clone().text());
  const signedIn = (await verify.json()) as SessionResponse;
  return parseAccountId(signedIn.account.accountId)!;
}

/** The 10-minute tick. */
async function tick(s: Service, at: number): Promise<void> {
  s.clock.now = at;
  await (s.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: at }, s.env as never);
}

/** The tips emails sent through Resend (this email's sender is known there), as body and headers. */
function tipsSent(s: Service): Array<{ body: Record<string, unknown>; headers: Record<string, string> }> {
  return s.calls.resend.filter((call) => call.body.subject === "getting the most out of dl");
}

function tipsTo(s: Service, address: string): Array<Record<string, unknown>> {
  return tipsSent(s).map((call) => call.body).filter((body) => (body.to as string[])[0] === address);
}

function tipRows(s: Service): Array<Record<string, unknown>> {
  return [...s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT * FROM user_emails WHERE kind = 'tips_d0' ORDER BY claimed_at").all()] as Array<Record<string, unknown>>;
}

describe("tips_d0: the plan line", () => {
  it("is built from the live limits: Free reads the Free line, each paid plan its own, every number labelled", () => {
    const config = readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" });
    assert.equal(tipsPlanLine("free", config), "your free plan has 10M tokens of deepseek v4.1 flash a week (95.5% caching applied), and it resets every week.");
    assert.equal(tipsPlanLine("starter", config), "your starter plan has 62M DeepSeek, or 100M Hy4, or 20M GLM a week (95.5% caching applied), and it resets every week.");
    assert.equal(tipsPlanLine("plus", config), "your plus plan has 300M DeepSeek, or 450M Hy4, or 90M GLM a week, plus 1.5M Kimi on top (95.5% caching applied), and it resets every week.");
    assert.equal(tipsPlanLine("max", config), "your max plan has 1B DeepSeek, or 1.5B Hy4, or 300M GLM a week, plus 4M Kimi on top (95.5% caching applied), and it resets every week.");
    for (const plan of ["free", "starter", "plus", "max"] as const) assert.match(tipsPlanLine(plan, config), /\(95\.5% caching applied\)/);
  });

  it("takes Resend whenever it is set, like every user email, and the binding when there is no key", () => {
    const binding = { send: async () => ({ messageId: "x" }) };
    const fetcher = async () => new Response();
    const routes = userEmailRoutes(binding, { resendApiKey: "re_key", broadcastEmailProvider: "cloudflare" }, fetcher);
    assert.deepEqual([userEmailRoute(routes, "tips_d0").transport?.provider, userEmailRoute(routes, "tips_d0").budgetClass], ["resend", "resend_bulk"]);
    assert.equal(userEmailRoute(routes, "welcome").transport?.provider, "resend");
    const noKey = userEmailRoutes(binding, { resendApiKey: undefined, broadcastEmailProvider: "resend" }, fetcher);
    assert.equal(userEmailRoute(noKey, "tips_d0").transport?.provider, "cloudflare");
  });
});

describe("tips_d0: who gets it and when", () => {
  it("goes an hour in, once, with each account's own plan line, from Nicole and reply to her", async () => {
    const s = await world();
    await freeAccount(s, 901, "free@example.com", NOW);
    await paidAccount(s, "plus@example.com", NOW, "plus");

    await tick(s, NOW + 30 * 60_000);
    assert.equal(tipsSent(s).length, 0, "30 minutes old: not yet");

    await tick(s, NOW + 2 * HOUR);
    const free = tipsTo(s, "free@example.com");
    const plus = tipsTo(s, "plus@example.com");
    assert.equal(free.length, 1, "2 hours old: yes");
    assert.equal(plus.length, 1, "the paid account the same day as its welcome");
    assert.match(String(free[0]!.text), /your free plan has 10M tokens of deepseek v4\.1 flash a week \(95\.5% caching applied\), and it resets every week\./);
    assert.match(String(free[0]!.text), /^hey,\n\ni'm nicole, i look after dl users\./);
    assert.match(String(plus[0]!.text), /your plus plan has 300M DeepSeek, or 450M Hy4, or 90M GLM a week, plus 1\.5M Kimi on top \(95\.5% caching applied\), and it resets every week\./);
    assert.doesNotMatch(String(plus[0]!.text), /free plan/, "a paid account never reads the Free line");
    const sent = tipsSent(s);
    for (const call of sent) {
      assert.equal(call.body.from, "Nicole <nicole.l@directionallylocal.com>");
      assert.equal(call.body.reply_to, "nicole.l@directionallylocal.com");
    }
    assert.equal((sent[0]!.headers["idempotency-key"] as string).startsWith("dl-user-email-tips_d0-"), true);
    // The claim records who got it and when.
    const rows = tipRows(s);
    assert.equal(rows.length, 2);
    for (const row of rows) assert.equal(row.status, "sent");
    assert.ok(rows.every((row) => typeof row.sent_at === "number"));

    await tick(s, NOW + 2 * HOUR + 10 * 60_000);
    await tick(s, NOW + 5 * HOUR);
    assert.equal(tipsSent(s).length, 2, "a second tick doesn't resend");
  });

  it("skips blocked accounts, people who pressed stop, internal service accounts and a dl.new account on no plan", async () => {
    const s = await world();
    const blocked = await freeAccount(s, 902, "blocked@example.com", NOW);
    const stopped = await freeAccount(s, 903, "stopped@example.com", NOW);
    await s.directory().setEmailStop(stopped);
    s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("UPDATE people SET status = 'blocked' WHERE github_id = ?").run(blocked);
    // An internal service account made now, given an email, is still skipped.
    const admin = await adminCookie(s);
    const made = await s.request("POST", "/admin/internal-accounts", { headers: { cookie: await adminCookie(s) }, body: { name: "svc-tips-test" } });
    assert.equal(made.status, 201, await made.clone().text());
    const internal = parseAccountId(((await made.json()) as { account: { accountId: string } }).account.accountId)!;
    await s.directory().setEmail(internal, "svc@example.com", false, NOW);
    // A dl.new account on no plan and not on the Free plan: no plan to write a line from, no email.
    const planless = await freeAccount(s, 904, "planless@example.com", NOW);
    s.namespaces.ACCOUNT!.instances.get(accountObjectName(planless))!.state.db.prepare("DELETE FROM meta WHERE key = 'free_plan_since'").run();

    await tick(s, NOW + 2 * HOUR);
    assert.deepEqual(tipsSent(s), []);
  });
});

describe("tips_d0: switches", () => {
  it("sends nothing while onboardingTips is off, and goes once it is flipped on", async () => {
    const s = await world({ ONBOARDING_TIPS: "false" });
    await freeAccount(s, 910, "off@example.com", NOW);
    await tick(s, NOW + 2 * HOUR);
    assert.equal(tipsSent(s).length, 0);

    const admin = await adminCookie(s);
    assert.equal((await s.request("POST", "/admin/config", { headers: { cookie: await adminCookie(s) }, body: { onboardingTips: true } })).status, 200);
    await tick(s, NOW + 2 * HOUR + 10 * 60_000);
    assert.equal(tipsTo(s, "off@example.com").length, 1);
  });

  it("is not held by the one-a-day rule", async () => {
    const s = await world();
    const account = await freeAccount(s, 911, "ado@example.com", NOW);
    const store = s.directory();
    assert.ok(await store.claimUserEmail({ githubId: account, kind: "plan_reset", period: "", now: NOW, adminIds: [], includeAdmins: false }), "another email went today");
    await store.finishUserEmail({ githubId: account, kind: "plan_reset", period: "", ok: true, now: NOW });
    await tick(s, NOW + 2 * HOUR);
    assert.equal(tipsTo(s, "ado@example.com").length, 1);
  });
});
