import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accountObjectName, parseAccountId } from "../src/accounts.js";
import { FREE_PLAN_DEFAULTS } from "../src/free-plan.js";
import { PROBE_CRON } from "../src/probes.js";
import { nudgeVariant } from "../src/nudge.js";
import { createService, type Service } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

/**
 * Experiment A1: the +30 minute "no first request" nudge email (nudge_30), a 50/50 account
 * holdout. From the 10-minute tick to dl.new accounts made 30 to 40 minutes ago with no first
 * request, treatment arm only; the control gets no email and no user_emails row, only the
 * a1_assigned funnel row. Off until the onboardingNudge setting is on and nudgeExperimentStartsAt
 * is set.
 */

const MIN = 60_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 1, 9); // Tue 1 Dec 2026, 09:00 UTC
const VARS = { ...PAID_VARS, PAID_PLANS: "true", RESEND_API_KEY: "re_test_key", ONBOARDING_NUDGE: "true", NUDGE_EXPERIMENT_STARTS_AT: String(NOW - HOUR), SPEED_PROBES: "false" };

/** The approved copy, verbatim (user-emails.ts nudge_30). */
const COPY = `hey,
you signed up for dl.new but haven't run anything yet. if something got in the way, i'd like to know.
the 2 things that trip people up most:
- dl isn't found after the install: open a new terminal, then run dl claude (or dl opencode, dl codex)
- on windows: irm https://dl.new/install.ps1 | iex (beta)
or just reply with what happened. one line helps a lot.
sina`;

/**
 * The same copy as it goes out: dl.new links carry the email's utm tags (trackEmailLinks), and
 * the install.ps1 one is quoted because a bare & breaks the irm paste in PowerShell (ENG-343).
 */
const TRACKED = COPY.replace("https://dl.new/install.ps1", '\"https://dl.new/install.ps1?utm_source=email&utm_medium=email&utm_campaign=nudge_30\"');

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

/** The 10-minute tick. */
async function tick(s: Service, at: number): Promise<void> {
  s.clock.now = at;
  await (s.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: at }, s.env as never);
}

/** The arm the experiment gives an account: sha256("a1:" + id), first byte even = treatment. */
async function variantOfId(id: number): Promise<"treatment" | "control"> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`a1:${id}`)));
  return bytes[0]! % 2 === 0 ? "treatment" : "control";
}

/**
 * A fresh account whose arm is `want` (the account number is random, so try a few). The probes
 * are made two hours ago, outside the nudge window, so only the chosen account is due.
 */
async function accountWithVariant(s: Service, want: "treatment" | "control", baseId: number, at: number): Promise<number> {
  for (let i = 0; i < 40; i++) {
    const account = await freeAccount(s, baseId + i, `nudge${baseId + i}@example.com`, NOW - 2 * HOUR);
    if ((await variantOfId(account)) === want) {
      s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("UPDATE people SET admitted_at = ? WHERE github_id = ?").run(at, account);
      return account;
    }
  }
  throw new Error(`no ${want} account in 40 tries`);
}

/** The nudge emails sent through Resend, by the kind tag (its subject is didnt_start's too). */
function nudgeSent(s: Service): Array<{ body: Record<string, unknown>; headers: Record<string, string> }> {
  return s.calls.resend.filter((call) => {
    const tags = call.body.tags as Array<{ name: string; value: string }> | undefined;
    return tags?.some((tag) => tag.name === "kind" && tag.value === "nudge_30") === true;
  });
}

function nudgeTo(s: Service, address: string): Array<Record<string, unknown>> {
  return nudgeSent(s).map((call) => call.body).filter((body) => (body.to as string[])[0] === address);
}

function nudgeRows(s: Service): Array<Record<string, unknown>> {
  return [...s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT * FROM user_emails WHERE kind = 'nudge_30' ORDER BY claimed_at").all()] as Array<Record<string, unknown>>;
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

describe("nudge_30: who gets it and when", () => {
  it("sends nothing at +29 minutes, then exactly one approved email inside the 30 to 40 minute window", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 1000, NOW);

    await tick(s, NOW + 29 * MIN);
    assert.equal(nudgeSent(s).length, 0, "29 minutes old: not yet");

    await tick(s, NOW + 30 * MIN);
    assert.equal(nudgeSent(s).length, 1, "30 minutes old: yes");
    const call = nudgeSent(s)[0]!;
    assert.match(String((call.body.to as string[])[0]), /^nudge1\d+@example\.com$/);
    assert.equal(call.body.subject, "did something get in the way?");
    assert.equal(call.body.from, "Sina <sina.m@directionallylocal.com>");
    assert.equal(call.body.reply_to, "sina.m@directionallylocal.com");
    assert.equal((call.headers["idempotency-key"] as string).startsWith("dl-user-email-nudge_30-"), true);
    const text = String(call.body.text);
    assert.ok(text.startsWith(`${TRACKED}\n\n`), text);
    assert.ok(text.endsWith(`\n\ndon't want these? ${stopLink(call)}\n`), text);
    assert.doesNotMatch(text, /\{\w+\}/, "no placeholder left");

    const rows = nudgeRows(s);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "sent");
    assert.equal(typeof rows[0]!.sent_at, "number");
    assert.equal(rows[0]!.github_id, account);

    await tick(s, NOW + 35 * MIN);
    assert.equal(nudgeSent(s).length, 1, "a later tick in the window doesn't resend");
  });

  it("gives the control no email and no user_emails row, only a1_assigned with variant control", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "control", 1100, NOW);

    await tick(s, NOW + 30 * MIN);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(nudgeRows(s).length, 0);
    assert.deepEqual(funnelProps(s, `a1_assigned:${account}`), { variant: "control" });
    assert.equal(funnelRows(s, "a1_sent").length, 0);
  });

  it("never nudges an account that already made a first request", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 1200, NOW);
    await s.directory().recordRequest({ githubId: account, isAdmin: false, at: NOW + 5 * MIN, model: "deepseek/deepseek-v4.1-flash-1214", promptTokens: 100, completionTokens: 10, cachedTokens: 0, chargedTokens: 110, costUsd: 0.001, status: "ok", latencyMs: 10 });

    await tick(s, NOW + 30 * MIN);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(nudgeRows(s).length, 0);
    assert.equal(funnelProps(s, `a1_assigned:${account}`), undefined, "not even a candidate");
  });

  it("skips unsubscribed, blocked, suspended, internal, admin and emailless accounts", async () => {
    const s = await world();
    const stopped = await accountWithVariant(s, "treatment", 1300, NOW);
    const blocked = await accountWithVariant(s, "treatment", 1400, NOW);
    const suspended = await accountWithVariant(s, "treatment", 1500, NOW);
    const admin = await accountWithVariant(s, "treatment", 1600, NOW);
    const emailless = await accountWithVariant(s, "treatment", 1700, NOW);
    const ordinary = await accountWithVariant(s, "treatment", 1800, NOW);
    const db = s.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
    await s.directory().setEmailStop(stopped);
    db.prepare("UPDATE people SET status = 'blocked' WHERE github_id = ?").run(blocked);
    db.prepare("UPDATE people SET status = 'suspended' WHERE github_id = ?").run(suspended);
    db.prepare("UPDATE people SET admitted_via = 'admin' WHERE github_id = ?").run(admin);
    const adminEmail = (db.prepare("SELECT email FROM people WHERE github_id = ?").all(admin)[0] as { email: string }).email;
    db.prepare("UPDATE people SET email = NULL WHERE github_id = ?").run(emailless);
    // An internal service account made now, given an email, is still skipped.
    const made = await s.request("POST", "/admin/internal-accounts", { headers: { cookie: await adminCookie(s) }, body: { name: "svc-nudge-test" } });
    assert.equal(made.status, 201, await made.clone().text());
    const internal = parseAccountId(((await made.json()) as { account: { accountId: string } }).account.accountId)!;
    await s.directory().setEmail(internal, "svc-nudge@example.com", false, NOW);

    await tick(s, NOW + 30 * MIN);
    assert.equal(nudgeSent(s).length, 1, "the one ordinary treatment account still gets it");
    assert.equal(nudgeRows(s).length, 1);
    assert.equal(nudgeRows(s)[0]!.github_id, ordinary);
    // Admins are left out of the candidates, so they are never assigned (and never emailed).
    for (const id of [stopped, blocked, suspended, admin, emailless, internal]) assert.equal(funnelProps(s, `a1_assigned:${id}`), undefined, `${id} was a candidate`);
    assert.equal(nudgeTo(s, adminEmail).length, 0, "the admin got no email either");
  });

  it("never assigns or emails an admin account", async () => {
    const s = await world();
    const admin = await accountWithVariant(s, "treatment", 2600, NOW);
    const db = s.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
    db.prepare("UPDATE people SET admitted_via = 'admin' WHERE github_id = ?").run(admin);
    const email = (db.prepare("SELECT email FROM people WHERE github_id = ?").all(admin)[0] as { email: string }).email;

    await tick(s, NOW + 30 * MIN);
    assert.equal(funnelProps(s, `a1_assigned:${admin}`), undefined, "an admin is not in the experiment's denominator");
    assert.equal(funnelProps(s, `a1_skipped:${admin}`), undefined, "and is never skipped either");
    assert.equal(nudgeTo(s, email).length, 0, "and gets no email");
    assert.equal(nudgeRows(s).length, 0);
    assert.equal(funnelRows(s, "a1_assigned").length, 0);
  });

  it("sends once across two consecutive ticks (the claim dedupes)", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 1900, NOW);

    await tick(s, NOW + 30 * MIN);
    await tick(s, NOW + 31 * MIN);
    assert.equal(nudgeSent(s).length, 1);
    assert.equal(nudgeRows(s).length, 1);
    assert.equal(nudgeRows(s)[0]!.github_id, account);
    assert.equal(funnelRows(s, "a1_sent").length, 1);
  });

  it("keeps the arm stable across a re-run and a fresh Worker instance", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 2000, NOW);
    const expected = await variantOfId(account);
    assert.equal(await nudgeVariant(account), expected, "the arm is a pure function of the account");

    await tick(s, NOW + 30 * MIN);
    assert.deepEqual(funnelProps(s, `a1_assigned:${account}`), { variant: expected });
    await tick(s, NOW + 31 * MIN);
    assert.equal(funnelRows(s, "a1_assigned").length, 1, "the assignment row is idempotent");
    assert.deepEqual(funnelProps(s, `a1_assigned:${account}`), { variant: expected });

    // A fresh Worker (a new service, same account number) assigns the same arm.
    const fresh = await world();
    fresh.directory();
    const freshDb = fresh.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
    freshDb.prepare("INSERT INTO people (github_id, login, status, admitted_at, admitted_via, level, email, email_norm, email_stop) VALUES (?, ?, 'active', ?, 'web', 'full', ?, ?, 0)").run(account, "acct", NOW, "fresh@example.com", "fresh@example.com");
    await tick(fresh, NOW + 30 * MIN);
    assert.deepEqual(funnelProps(fresh, `a1_assigned:${account}`), { variant: expected });
  });

  it("records a1_skipped with reason activated when the account activates between candidacy and the claim", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 2100, NOW);
    const dir = s.directory();
    const db = s.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
    const original = dir.claimUserEmail.bind(dir);
    // The account is a candidate (no first request at query time), then activates just before the
    // claim: the claim's own transaction sees the request and refuses it.
    dir.claimUserEmail = async (input: Parameters<typeof dir.claimUserEmail>[0]) => {
      db.prepare("UPDATE people SET first_request_at = ? WHERE github_id = ?").run(NOW + 1, account);
      return original(input);
    };

    await tick(s, NOW + 30 * MIN);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(nudgeRows(s).length, 0);
    assert.deepEqual(funnelProps(s, `a1_assigned:${account}`), { variant: "treatment" });
    assert.deepEqual(funnelProps(s, `a1_skipped:${account}`), { variant: "treatment", reason: "activated" });
    assert.equal(funnelRows(s, "a1_sent").length, 0);
  });
});

describe("nudge_30: switches", () => {
  it("sends nothing while onboardingNudge is off, and goes once it is flipped on", async () => {
    const s = await world({ ONBOARDING_NUDGE: "false" });
    const account = await accountWithVariant(s, "treatment", 2200, NOW);
    await tick(s, NOW + 30 * MIN);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(funnelProps(s, `a1_assigned:${account}`), undefined);

    assert.equal((await s.request("POST", "/admin/config", { headers: { cookie: await adminCookie(s) }, body: { onboardingNudge: true } })).status, 200);
    await tick(s, NOW + 31 * MIN);
    assert.equal(nudgeSent(s).length, 1);
  });

  it("sends nothing when nudgeExperimentStartsAt is 0 (never started)", async () => {
    const s = await world({ NUDGE_EXPERIMENT_STARTS_AT: "0" });
    await accountWithVariant(s, "treatment", 2300, NOW);
    await tick(s, NOW + 30 * MIN);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(funnelRows(s, "a1_assigned").length, 0);
  });

  it("sends nothing to an account admitted before nudgeExperimentStartsAt", async () => {
    const s = await world({ NUDGE_EXPERIMENT_STARTS_AT: String(NOW + HOUR) });
    await accountWithVariant(s, "treatment", 2400, NOW);
    await tick(s, NOW + 30 * MIN);
    assert.equal(nudgeSent(s).length, 0);
    assert.equal(funnelRows(s, "a1_assigned").length, 0);
  });

  it("is not held by the one-a-day rule", async () => {
    const s = await world();
    const account = await accountWithVariant(s, "treatment", 2500, NOW);
    const store = s.directory();
    assert.ok(await store.claimUserEmail({ githubId: account, kind: "plan_reset", period: "", now: NOW, adminIds: [], includeAdmins: false }), "another email went today");
    await store.finishUserEmail({ githubId: account, kind: "plan_reset", period: "", ok: true, now: NOW });
    await tick(s, NOW + 30 * MIN);
    assert.equal(nudgeSent(s).length, 1);
  });
});
