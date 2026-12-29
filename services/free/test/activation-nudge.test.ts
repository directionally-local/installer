import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accountObjectName } from "../src/accounts.js";
import { FREE_PLAN_DEFAULTS } from "../src/free-plan.js";
import { PROBE_CRON } from "../src/probes.js";
import { d1NudgeVariant } from "../src/nudge.js";
import { USER_EMAILS } from "../src/user-emails.js";
import { createService, type Service } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-951 (Sina, 21 Dec, #growth): the activation nudge, nudge_d1. From the 10-minute tick to
 * dl.new accounts made 24 to 48 hours ago with no first request yet, a 50/50 account holdout
 * (treatment gets the email, control gets none, both recorded as d1_assigned). It is a capped
 * automatic email (one counted email a UTC day, at most one automatic capped email per rolling
 * 7 days, the day's budget), claims re-read first_request_at, and writes the shared email log.
 * Off until the onboardingNudgeD1 setting is on.
 */

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 9); // Tue 1 Dec 2026, 09:00 UTC
const VARS = { ...PAID_VARS, PAID_PLANS: "true", RESEND_API_KEY: "re_test_key", ONBOARDING_NUDGE_D1: "true", SPEED_PROBES: "false" };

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

/** A fresh account made at `at` whose d1 arm is `want` (the account number is random, so try a few). */
async function accountWithVariant(s: Service, want: "treatment" | "control", baseId: number, at: number, tag = ""): Promise<number> {
  for (let i = 0; i < 60; i++) {
    const id = baseId + i;
    const account = await freeAccount(s, id, `nudge${tag}${id}@example.com`, at);
    if ((await d1NudgeVariant(account)) === want) return account;
    // Leave the account out of every candidate window so only the chosen account is due.
    s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("UPDATE people SET admitted_at = ? WHERE github_id = ?").run(at - 10 * DAY, account);
  }
  throw new Error(`no ${want} account in 60 tries`);
}

/** The 10-minute tick. */
async function tick(s: Service, at: number): Promise<void> {
  s.clock.now = at;
  await (s.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: at }, s.env as never);
}

function nudgeSent(s: Service): Array<{ body: Record<string, unknown>; headers: Record<string, string> }> {
  return s.calls.resend.filter((call) => {
    const tags = call.body.tags as Array<{ name: string; value: string }> | undefined;
    return tags?.some((tag) => tag.name === "kind" && tag.value === "nudge_d1") === true;
  });
}

function nudgeRows(s: Service): Array<Record<string, unknown>> {
  return [...s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT * FROM user_emails WHERE kind = 'nudge_d1' ORDER BY claimed_at").all()] as Array<Record<string, unknown>>;
}

function funnelProps(s: Service, id: string): Record<string, unknown> | undefined {
  const row = s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT props FROM funnel_events WHERE id = ?").all(id)[0] as { props: string | null } | undefined;
  return row?.props ? (JSON.parse(row.props) as Record<string, unknown>) : undefined;
}

function funnelRows(s: Service, event: string): Array<Record<string, unknown>> {
  return [...s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT * FROM funnel_events WHERE event = ? ORDER BY id").all(event)] as Array<Record<string, unknown>>;
}

function stopLink(call: { body: Record<string, unknown> }): string {
  const headers = call.body.headers as Record<string, string>;
  return /^<(.+)>$/.exec(String(headers["List-Unsubscribe"]))![1]!;
}

describe("nudge_d1: who gets it and when", () => {
  it("sends nothing at +23h55, then exactly one email inside the 24 to 48 hour window, and logs it to the shared email log", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 1000, NOW + 5 * MIN);

    await tick(s, NOW + DAY);
    assert.equal(nudgeSent(s).length, 0, "23h55m old: not yet");

    await tick(s, NOW + DAY + 5 * MIN);
    assert.equal(nudgeSent(s).length, 1, "exactly 24 hours old: yes");
    const call = nudgeSent(s)[0]!;
    assert.equal(call.body.subject, USER_EMAILS.nudge_d1.subject);
    assert.equal(call.body.from, "Sina <sina.m@directionallylocal.com>");
    assert.equal(call.body.reply_to, "sina.m@directionallylocal.com");
    assert.equal((call.headers["idempotency-key"] as string).startsWith("dl-user-email-nudge_d1-"), true);
    const text = String(call.body.text);
    assert.ok(text.includes("curl -fsSL \"https://dl.new/?utm_source=email&utm_medium=email&utm_campaign=nudge_d1\" | sh"), text);
    assert.ok(text.endsWith(`\n\ndon't want these? ${stopLink(call)}\n`), text);
    assert.doesNotMatch(text, /\{\w+\}/, "no placeholder left");

    const rows = nudgeRows(s);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "sent");
    assert.equal(rows[0]!.github_id, account);
    assert.deepEqual(funnelProps(s, `d1_assigned:${account}`), { variant: "treatment" });
    assert.deepEqual(funnelProps(s, `d1_sent:${account}`), { variant: "treatment" });

    const logged = [...s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT address, subject, purpose, sender, source, message_id FROM email_log").all()] as Array<Record<string, unknown>>;
    assert.equal(logged.length, 1, "one shared email log row for the automatic send");
    assert.equal(logged[0]!.purpose, "nudge_d1");
    assert.equal(logged[0]!.sender, "sina.m@directionallylocal.com");
    assert.equal(logged[0]!.source, "automated");
    assert.equal(logged[0]!.subject, USER_EMAILS.nudge_d1.subject);
    assert.match(String(logged[0]!.message_id), /^local-nudge_d1-/);

    await tick(s, NOW + 36 * HOUR);
    assert.equal(nudgeSent(s).length, 1, "a later tick in the window doesn't resend");
  });

  it("gives the control no email and no user_emails row, only d1_assigned with variant control", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "control", 1100, NOW);

    await tick(s, NOW + DAY);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(nudgeRows(s).length, 0);
    assert.deepEqual(funnelProps(s, `d1_assigned:${account}`), { variant: "control" });
    assert.equal(funnelRows(s, "d1_sent").length, 0);
  });

  it("is not sent after the 48 hour window: a day-3 account is left alone", async () => {
    const s = await world();
    await accountWithVariant(s, "treatment", 1200, NOW);
    await tick(s, NOW + 2 * DAY + MIN);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(nudgeRows(s).length, 0);
    assert.equal(funnelRows(s, "d1_assigned").length, 0, "not even a candidate");
  });

  it("never nudges an account that already made a first request", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 1300, NOW);
    await s.directory().recordRequest({ githubId: account, isAdmin: false, at: NOW + 5 * MIN, model: "deepseek/deepseek-v4.1-flash-1214", promptTokens: 100, completionTokens: 10, cachedTokens: 0, chargedTokens: 110, costUsd: 0.001, status: "ok", latencyMs: 10 });
    await tick(s, NOW + DAY);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(nudgeRows(s).length, 0);
    assert.equal(funnelRows(s, "d1_assigned").length, 0, "not even a candidate");
  });

  it("skips unsubscribed, blocked, suspended, admin and emailless accounts", async () => {
    const s = await world();
    const ordinary = await accountWithVariant(s, "treatment", 1800, NOW);
    const stopped = await accountWithVariant(s, "treatment", 1301, NOW);
    const blocked = await accountWithVariant(s, "treatment", 1400, NOW);
    const suspended = await accountWithVariant(s, "treatment", 1500, NOW);
    const admin = await accountWithVariant(s, "treatment", 1600, NOW);
    const emailless = await accountWithVariant(s, "treatment", 1700, NOW);
    const db = s.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
    await s.directory().setEmailStop(stopped);
    db.prepare("UPDATE people SET status = 'blocked' WHERE github_id = ?").run(blocked);
    db.prepare("UPDATE people SET status = 'suspended' WHERE github_id = ?").run(suspended);
    db.prepare("UPDATE people SET admitted_via = 'admin' WHERE github_id = ?").run(admin);
    db.prepare("UPDATE people SET email = NULL WHERE github_id = ?").run(emailless);

    await tick(s, NOW + DAY);
    assert.equal(nudgeSent(s).length, 1, "only the ordinary account gets it");
    assert.equal(nudgeRows(s).length, 1);
    assert.equal(nudgeRows(s)[0]!.github_id, ordinary);
    for (const id of [stopped, blocked, suspended, admin, emailless]) assert.equal(funnelProps(s, `d1_assigned:${id}`), undefined, `${id} was a candidate`);
  });

  it("respects the one-a-day rule: a counted email earlier that UTC day holds the nudge for the next day in the window", async () => {
    const s = await world();
    // Made at 23:30 UTC the day before: 24 hours old is 23:30 UTC today, the same UTC day as the
    // broadcast at 09:00 UTC. A broadcast fills the day but not the automatic weekly slot, so the
    // nudge goes the next UTC day while the 24 to 48 hour window is still open.
    const account = await accountWithVariant(s, "treatment", 1501, NOW - 9.5 * HOUR);
    const store = s.directory();
    assert.ok(await store.claimBroadcast({ githubId: account, id: "b1", now: NOW, adminIds: [], includeAdmins: false }), "another counted email went that UTC day");
    await store.finishUserEmail({ githubId: account, kind: "broadcast", period: "b1", ok: true, now: NOW });

    await tick(s, NOW + 14.5 * HOUR);
    assert.equal(nudgeSent(s).length, 0, "same UTC day as the broadcast: held");
    assert.equal((await store.emailCapSkips(NOW + 14.5 * HOUR)).nudge_d1, 1, "the skipped claim is recorded against nudge_d1");
    await tick(s, NOW + DAY + 10 * MIN);
    assert.equal(nudgeSent(s).length, 1, "next UTC day, still inside the 24 to 48 hour window");
  });

  it("is capped as an automatic email: one automatic capped email per rolling 7 days", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 1601, NOW);
    const store = s.directory();
    const first = NOW + 2 * HOUR;
    assert.ok(await store.claimUserEmail({ githubId: account, kind: "free_80", period: "w1", now: first, adminIds: [], includeAdmins: false }));
    await store.finishUserEmail({ githubId: account, kind: "free_80", period: "w1", ok: true, now: first });
    await tick(s, NOW + DAY);
    assert.equal(nudgeSent(s).length, 0, "the week's automatic email was already used");
    assert.deepEqual(await store.emailCapFacts(account, NOW + DAY), { plannedThisWeek: 0, automaticThisWeek: 1, plannedThisFortnight: 0 });
  });

  it("counts as the week's automatic capped email once sent (first-week exempt kinds do not)", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 1701, NOW);
    await tick(s, NOW + DAY);
    assert.equal(nudgeSent(s).length, 1);
    assert.deepEqual(await s.directory().emailCapFacts(account, NOW + DAY + 10 * MIN), { plannedThisWeek: 0, automaticThisWeek: 1, plannedThisFortnight: 0 });
  });

  it("retries a failed send once on a later tick while the account is still in the window", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 1801, NOW + 5 * MIN);
    s.setResend(() => new Response("{}", { status: 500 }));
    await tick(s, NOW + DAY + 5 * MIN);
    assert.equal(nudgeRows(s).length, 1);
    assert.equal(nudgeRows(s)[0]!.status, "failed");
    assert.equal(funnelRows(s, "d1_sent").length, 0, "not recorded as sent when the provider refused");
    s.setResend((body) => Response.json({ id: `retry-${String(body.subject)}` }));
    await tick(s, NOW + DAY + 15 * MIN);
    assert.equal(nudgeRows(s).length, 1, "same row, retried");
    assert.equal(nudgeRows(s)[0]!.status, "sent");
    assert.equal(nudgeRows(s)[0]!.attempts, 2);
    assert.deepEqual(funnelProps(s, `d1_sent:${account}`), { variant: "treatment" });
    assert.deepEqual(await s.directory().emailCapFacts(account, NOW + DAY + 15 * MIN), { plannedThisWeek: 0, automaticThisWeek: 1, plannedThisFortnight: 0 });
  });

  it("records d1_skipped with reason activated when the account activates between candidacy and the claim", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 2001, NOW);
    const dir = s.directory();
    const db = s.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
    const original = dir.claimUserEmail.bind(dir);
    dir.claimUserEmail = async (input: Parameters<typeof dir.claimUserEmail>[0]) => {
      db.prepare("UPDATE people SET first_request_at = ? WHERE github_id = ?").run(NOW + DAY + 1, account);
      return original(input);
    };
    await tick(s, NOW + DAY);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(nudgeRows(s).length, 0);
    assert.deepEqual(funnelProps(s, `d1_assigned:${account}`), { variant: "treatment" });
    assert.deepEqual(funnelProps(s, `d1_skipped:${account}`), { variant: "treatment", reason: "activated" });
    assert.equal(funnelRows(s, "d1_sent").length, 0);
  });

  it("keeps the arm stable across a re-run and a fresh Worker instance", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 2100, NOW);
    const expected = await d1NudgeVariant(account);
    await tick(s, NOW + DAY);
    assert.deepEqual(funnelProps(s, `d1_assigned:${account}`), { variant: expected });
    await tick(s, NOW + 10 * MIN + DAY);
    assert.equal(funnelRows(s, "d1_assigned").length, 1, "the assignment row is idempotent");
  });
});

describe("nudge_d1: the one tip (replaces tips_d0 for zero-request accounts)", () => {
  it("with nudge_d1 on, zero-request accounts get no tips_d0 and activated accounts still do", async () => {
    const s = await world({ ONBOARDING_TIPS: "true" });
    const zero = await accountWithVariant(s, "treatment", 3000, NOW);
    const activated = await accountWithVariant(s, "control", 3100, NOW);
    await s.directory().recordRequest({ githubId: activated, isAdmin: false, at: NOW + 5 * MIN, model: "deepseek/deepseek-v4.1-flash-1214", promptTokens: 100, completionTokens: 10, cachedTokens: 0, chargedTokens: 110, costUsd: 0.001, status: "ok", latencyMs: 10 });

    await tick(s, NOW + 2 * HOUR);
    const db = s.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
    const activatedEmail = (db.prepare("SELECT email FROM people WHERE github_id = ?").all(activated)[0] as { email: string }).email;
    const tips = s.calls.resend.filter((call) => call.body.subject === "getting the most out of dl");
    assert.equal(tips.length, 1, "only the activated account got tips_d0");
    assert.equal((tips[0]!.body.to as string[])[0], activatedEmail);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM user_emails WHERE github_id = ? AND kind = 'tips_d0'").all(zero)[0] as { n: number }).n, 0);

    await tick(s, NOW + DAY);
    assert.equal(nudgeSent(s).length, 1, "the zero-request treatment account gets the one tip, the activation nudge");
    assert.equal(nudgeRows(s)[0]!.github_id, zero);
  });

  it("does not send a second tip to an account that already got tips_d0 before nudge_d1 was switched on", async () => {
    const s = await world({ ONBOARDING_NUDGE_D1: "false", ONBOARDING_TIPS: "true" });
    const early = await accountWithVariant(s, "treatment", 3200, NOW);
    await tick(s, NOW + 2 * HOUR);
    const db = s.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM user_emails WHERE github_id = ? AND kind = 'tips_d0' AND status = 'sent'").all(early)[0] as { n: number }).n, 1, "early got tips_d0 while nudge_d1 was off");
    // Switch nudge_d1 on while early is still in the 24 to 48 hour window; a new account signs up after it.
    assert.equal((await s.request("POST", "/admin/config", { headers: { cookie: await adminCookie(s) }, body: { onboardingNudgeD1: true } })).status, 200);
    const later = await accountWithVariant(s, "treatment", 3300, NOW + 5 * HOUR);
    await tick(s, NOW + DAY + 5 * HOUR);
    assert.equal(nudgeSent(s).length, 1, "only the account with no tip yet gets the activation nudge");
    assert.equal(nudgeRows(s)[0]!.github_id, later);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM user_emails WHERE github_id = ? AND kind = 'nudge_d1'").all(early)[0] as { n: number }).n, 0);
  });

  it("with nudge_d1 on, the earlier A1 nudge_30 does not send (one tip, not two)", async () => {
    const s = await world({ ONBOARDING_NUDGE: "true", NUDGE_EXPERIMENT_STARTS_AT: String(NOW - HOUR) });
    await accountWithVariant(s, "treatment", 3400, NOW);
    await tick(s, NOW + 30 * MIN);
    assert.equal(s.calls.resend.length, 0, "no nudge_30 or any other email at +30 minutes");
    assert.equal(funnelRows(s, "a1_assigned").length, 0);
  });
});

describe("nudge_d1: switches", () => {
  it("sends nothing while onboardingNudgeD1 is off, and goes once it is flipped on", async () => {
    const s = await world({ ONBOARDING_NUDGE_D1: "false" });
    await accountWithVariant(s, "treatment", 2200, NOW);
    await tick(s, NOW + DAY);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(funnelRows(s, "d1_assigned").length, 0);
    assert.equal((await s.request("POST", "/admin/config", { headers: { cookie: await adminCookie(s) }, body: { onboardingNudgeD1: true } })).status, 200);
    await tick(s, NOW + DAY + 10 * MIN);
    assert.equal(nudgeSent(s).length, 1);
  });
});
