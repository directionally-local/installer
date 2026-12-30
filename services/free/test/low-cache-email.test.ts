import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accountObjectName } from "../src/accounts.js";
import { readFreeConfig } from "../src/config.js";
import { policyOf } from "../src/queue.js";
import { PLAN_DEFAULTS, PLAN_MODEL_KEYS, countedLimit } from "../src/plans.js";
import { lowCacheDue, lowCacheFreeDue, lowCacheStarterBudget, lowCacheWindowsDue } from "../src/c1.js";
import { FREE_PLAN_DEFAULTS } from "../src/free-plan.js";
import { weekStart } from "../src/week.js";
import { ADMIN_ID, MODEL, createService, type Service } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

// After the harness: app.js loads cloudflare:workers, which the harness resolves.
const { DIGEST_CRON } = await import("../src/app.js");
const { PROBE_CRON } = await import("../src/probes.js");

/**
 * The low-cache warning email (c1_low_cache, ENG-495 / ENG-665). Free and Starter accounts whose
 * last 20 requests of the week are two windows of 10 both under 80% cached, with 30+ requests on
 * 2+ UTC days and 2+ UTC days left, are emailed with no holdout. Dark until the lowCacheWarning
 * setting is on.
 */

const DAY = 86_400_000;
/** Wednesday 16 Dec 2026, 01:00 UTC: a daily run with the week's 2+ days still ahead. */
const RUN = Date.parse("2026-12-16T01:00:00Z");
const WEEK = weekStart(RUN);
/** The run on Saturday 19 Dec, when fewer than 2 whole UTC days are left. */
const SATURDAY = Date.parse("2026-12-19T01:00:00Z");

const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
// No GITHUB_CLIENT_SECRET: with one set, the admin sign-in tries a real GitHub exchange.
const VARS = { TOKEN_SIGNING_KEY: BASE.TOKEN_SIGNING_KEY, OPENROUTER_API_KEY: BASE.OPENROUTER_API_KEY, GITHUB_CLIENT_ID: BASE.GITHUB_CLIENT_ID, ...PAID_VARS, PAID_PLANS: "true", RESEND_API_KEY: "re_test_key", FREE_PLAN: "on", SPEED_PROBES: "false" };

/** The copy, verbatim (user-emails.ts c1_low_cache, the same body as free_tip), before the utm tags. */
const COPY = `hey,

here's a visual guide and what we recommend: https://dl.new/caching

this week {cache}% of what you sent was cached. if you need help optimizing your prompt, just reply to this email.

your usage: https://dl.new/usage

sina`;

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...VARS, LOW_CACHE_WARNING: "true", ...vars });
  service.clock.now = RUN;
  return service;
}

/** An account admitted straight through the Directory, with an email. */
async function person(s: Service, githubId: number, email: string | null = `u${githubId}@example.com`, at = RUN - 3 * DAY): Promise<void> {
  const result = await s.directory().admit({
    githubId,
    login: `gh${githubId}`,
    isAdmin: githubId === ADMIN_ID,
    inviteCode: undefined,
    clientDeviceId: null,
    accountTooNew: false,
    openAdmission: true,
    inviteOnly: false,
    maxActive: 500,
    policy: policyOf(readFreeConfig(s.env)),
    now: at,
  });
  assert.equal(result.ok, true);
  if (email) await s.directory().setEmail(githubId, email, false, at);
  await s.account(githubId).activate({ githubId, login: `gh${githubId}`, isAdmin: githubId === ADMIN_ID, now: at });
}

/** One request in the log: prompt tokens, of which `cached` came from the cache. */
async function usage(s: Service, githubId: number, at: number, prompt: number, cached: number, completion = 0): Promise<void> {
  await s.directory().recordRequest({ githubId, isAdmin: githubId === ADMIN_ID, at, model: MODEL, promptTokens: prompt, completionTokens: completion, cachedTokens: cached, chargedTokens: prompt, costUsd: 0, status: "ok", latencyMs: 1 });
}

/** Records `count` requests at `share` cache, one minute apart from `startAt`, each `prompt` tokens. */
async function requestsAt(s: Service, githubId: number, count: number, share: number, startAt: number, prompt = 100_000): Promise<void> {
  for (let i = 0; i < count; i++) {
    await usage(s, githubId, startAt + i * 60_000, prompt, Math.round(prompt * share));
  }
}

/**
 * A week of usage at `share` cache: 30 requests (the default) over two UTC days (Tuesday and
 * Wednesday), so it clears the 30-request and 2-day rules. 0.75 is under the 80% warning line.
 */
async function week(s: Service, githubId: number, prompt = 5_000_000, share = 0.75, count = 30): Promise<void> {
  const each = Math.floor(prompt / count);
  const remainder = prompt - each * count;
  const firstDay = Math.ceil(count / 2);
  // ENG-1180: the daily pass is bounded to accounts with a request in the last 15 minutes (like
  // the tick), so the second day's requests land in the 00:45-01:00 UTC window before RUN: the
  // 01:05 UTC pass sees them, and a POST /admin/low-cache/run at the RUN clock also sees them
  // (its query is unbounded). The first day's stay a day earlier (the 2-UTC-day rule).
  for (let i = 0; i < count; i++) {
    const p = each + (i === count - 1 ? remainder : 0);
    const at = i < firstDay ? RUN - DAY + i * 60_000 : RUN - 15 * 60_000 + (i - firstDay) * 60_000;
    await usage(s, githubId, at, p, Math.round(p * share));
  }
}

/** Makes the account a paying subscriber on `tier`. */
async function subscribe(s: Service, githubId: number, tier: "starter" | "plus" | "max"): Promise<void> {
  // A real upgrade starts on the Free plan and keeps its freePlan mark, so keep it here too.
  await s.account(githubId).startFreePlan(RUN - 2 * DAY);
  await s.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: RUN + 60 * DAY, eventAt: 1 });
  assert.equal(await s.account(githubId).setPlanTier(tier), true);
}

/** The daily run: the 01:00 UTC digest cron, then the 01:05 UTC tick that runs the daily low-cache pass (ENG-1180). */
async function daily(s: Service, at = RUN): Promise<void> {
  s.clock.now = at;
  await (s.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: DIGEST_CRON, scheduledTime: at }, s.env as never);
  // ENG-1180: the daily low-cache pass runs on the first tick after 01:00 UTC (01:05), not inside
  // the digest call; the 01:05 tick is a PROBE_CRON run on the same UTC day as `at`.
  const d = new Date(at);
  const passAt = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 1, 5, 0);
  s.clock.now = passAt;
  await (s.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: passAt }, s.env as never);
}

/** One 10-minute PROBE_CRON tick: the path that also runs tips and nudge. */
async function tick(s: Service, at: number): Promise<void> {
  s.clock.now = at;
  await (s.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: at }, s.env as never);
}

/** The arm the experiment gives an account: sha256("c1:" + id), first byte even = email. */
async function variantOfId(id: number): Promise<"email" | "control"> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`c1:${id}`)));
  return bytes[0]! % 2 === 0 ? "email" : "control";
}

/** A fresh id whose arm is `want`. */
async function idWithVariant(s: Service, want: "email" | "control", base: number): Promise<number> {
  for (let i = 0; i < 40; i++) {
    const id = base + i;
    if ((await variantOfId(id)) === want) {
      await person(s, id);
      return id;
    }
  }
  throw new Error(`no ${want} id in 40 tries`);
}

function c1Sent(s: Service): Array<{ body: Record<string, unknown>; headers: Record<string, string> }> {
  return s.calls.resend.filter((call) => {
    const tags = call.body.tags as Array<{ name: string; value: string }> | undefined;
    return tags?.some((tag) => tag.name === "kind" && tag.value === "c1_low_cache") === true;
  });
}

function c1Rows(s: Service): Array<Record<string, unknown>> {
  return [...s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT * FROM user_emails WHERE kind = 'c1_low_cache' ORDER BY claimed_at").all()] as Array<Record<string, unknown>>;
}

function events(s: Service, event: string): Array<Record<string, unknown>> {
  return [...s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("SELECT * FROM funnel_events WHERE event = ? ORDER BY id").all(event)] as Array<Record<string, unknown>>;
}

function propsOf(row: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(String(row.props)) as Record<string, unknown>;
}

describe("c1_low_cache: who gets it", () => {
  it("emails an eligible Free account once, with the approved copy and the guide link", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);

    await daily(s);

    assert.equal(c1Sent(s).length, 1, "one email");
    const call = c1Sent(s)[0]!;
    assert.equal(String((call.body.to as string[])[0]), `u${id}@example.com`);
    assert.equal(String(call.body.subject), "your tokens are going 4.1x faster than they should");
    const text = String(call.body.text);
    const utm = "?utm_source=email&utm_medium=email&utm_campaign=c1_low_cache";
    const expected = COPY.replace("{cache}", "75").replace("{x}", "4.1").replace("https://dl.new/caching", `https://dl.new/caching${utm}`).replace("https://dl.new/usage", `https://dl.new/usage${utm}`);
    assert.ok(text.startsWith(expected), text.split("\n")[0]);
    assert.match(text, /75% of what you sent was cached\./);
    assert.match(text, /if you need help optimizing your prompt, just reply to this email\./);
    assert.match(text, /utm_campaign=c1_low_cache/);
    // ENG-676: Sina's approved copy, the same body as free_tip. No name, no checklist, no
    // "planned cache rate", no plan name or price.
    for (const gone of ["joe", "checklist", "planned cache rate", "across dl", "/compact", "$7", "free plan"]) assert.ok(!text.toLowerCase().includes(gone), `no ${gone} in the email`);
    assert.equal((text.match(/https:\/\/dl\.new\/caching/g) ?? []).length, 1, "one guide link");
    // No plan figure, no 7x in the email (Ash: the 7x line is NOT in the email).
    assert.doesNotMatch(text, /7x|\b(62M|46M|300M|1B|\$\d+)/);
    assert.equal(String(call.body.reply_to), "sina.m@directionallylocal.com");

    assert.equal(c1Rows(s).length, 1, "one user_emails row");
    assert.equal(String(c1Rows(s)[0]!.status), "sent");
    const assigned = events(s, "c1_assigned");
    assert.equal(assigned.length, 1);
    // budgetUsedPct reads the account meter; these requests went into the Directory log directly,
    // so it is 0 here (lowCacheBudget is unit-tested below on the real numbers).
    assert.deepEqual(propsOf(assigned[0]!), { variant: "email", cacheShare: 0.75, budgetUsedPct: 0 });
    assert.equal(events(s, "c1_sent").length, 1);
  });

  it("judges an account on the 10-minute tick, not only on the daily run (ENG-676)", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    // 30 requests at 75% cached over two UTC days, the 30th at RUN - 1 min: request 30 is crossed
    // a minute before the tick, so the tick is the first run that can see the finished windows.
    for (let i = 0; i < 30; i++) {
      const at = i < 15 ? RUN - DAY + i * 60_000 : RUN - 15 * 60_000 + (i - 15) * 30_000;
      await usage(s, id, at, 166_667, Math.round(166_667 * 0.75));
    }
    await tick(s, RUN);
    assert.equal(c1Sent(s).length, 1, "the tick emailed it, with no daily run");
    assert.equal(c1Rows(s).length, 1);
    // A second tick in the same week sends nothing more (c1_assigned excludes it, cooldown holds).
    await tick(s, RUN + 10 * 60_000);
    assert.equal(c1Sent(s).length, 1);
  });

  it("catches a cold stretch already followed by warm requests on the tick (ENG-676, Amos)", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5400);
    // 50 requests over two UTC days ending 8 minutes before the tick: 11-20 and 21-30 cold at
    // 70%, the rest warm at 96%. The latest 20 (31-50) are warm; boundary 30 is the cold pair.
    for (let i = 0; i < 50; i++) {
      // 25 requests at 22:00 UTC the day before, then 25 ending 8 minutes before the tick.
      const at = i < 25 ? RUN - 3 * 3_600_000 + i * 30_000 : RUN - 20 * 60_000 + (i - 25) * 30_000;
      const share = i >= 10 && i < 30 ? 0.7 : 0.96;
      await usage(s, id, at, 100_000, Math.round(100_000 * share));
    }
    await tick(s, RUN);
    assert.equal(c1Sent(s).length, 1, "the cold boundary fires even though the last 20 are warm");
  });

  it("scans only accounts with a request in the last 15 minutes on the tick; the bounded daily pass too, and the next request catches a quiet one on the tick (ENG-1180)", async () => {
    const s = await world();
    const quiet = await idWithVariant(s, "email", 5200);
    await week(s, quiet); // last request at 00:59 UTC, 6 minutes before the 01:05 daily pass
    await tick(s, RUN - 15 * 60_000);
    assert.equal(c1Sent(s).length, 0, "a tick before the request's window: not scanned");
    // The bounded daily pass (01:05 UTC, activeSince = now - 15 min) covers 00:50-01:05, so it
    // catches `quiet` whose last request is at 00:59.
    await daily(s);
    assert.equal(c1Sent(s).length, 1, "the bounded daily pass catches it (last request in its window)");
  });

  it("has no holdout: the account sha256 puts in the old control arm is emailed too (ENG-665)", async () => {
    const s = await world();
    const id = await idWithVariant(s, "control", 5000);
    await week(s, id);

    await daily(s);

    assert.equal(c1Sent(s).length, 1, "every account is emailed");
    assert.deepEqual(propsOf(events(s, "c1_assigned")[0]!), { variant: "email", cacheShare: 0.75, budgetUsedPct: 0 });
  });

  it("sends and records nothing while the flag is off", async () => {
    const s = await world({ LOW_CACHE_WARNING: "false" });
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);

    await daily(s);

    assert.equal(c1Sent(s).length, 0);
    assert.equal(c1Rows(s).length, 0);
    assert.equal(events(s, "c1_assigned").length, 0);
    assert.equal(events(s, "low_cache_check").length, 0, "the run never evaluated anyone");
  });

  it("leaves out a week whose last 20 requests are at or above 80% cached", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id, 5_000_000, 0.8);

    await daily(s);

    assert.equal(c1Sent(s).length, 0, "80% is at the line");
  });

  it("leaves out a week at or above 80% cached, at any volume", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id, 50_000_000, 0.955);

    await daily(s);

    assert.equal(c1Sent(s).length, 0, "at the plan mix");
    assert.equal(c1Rows(s).length, 0);
  });

  it("emails a small week with 30+ requests: there is no real-token floor (ENG-665)", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id, 3_000, 0.5);

    await daily(s);

    assert.equal(c1Sent(s).length, 1);
  });

  it("leaves out usage that all landed on one UTC day", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    // All 30 requests on Wednesday, not Tuesday and Wednesday.
    await requestsAt(s, id, 30, 0.5, RUN - 15 * 60_000);

    await daily(s);

    assert.equal(c1Sent(s).length, 0);
  });

  it("sends nothing when the first 20 requests are cold and the last 20 are at 96% cached", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await requestsAt(s, id, 20, 0, RUN - DAY);
    await requestsAt(s, id, 20, 0.96, RUN - 15 * 60_000);

    await daily(s);

    assert.equal(c1Sent(s).length, 0);
    // ENG-676: the check records both windows, so a week that looks bad over the whole week but
    // is caching well now is visible as such.
    const rows = events(s, "low_cache_check");
    assert.equal(rows.length, 1);
    const props = propsOf(rows[0]!);
    assert.equal(props.index, 40);
    assert.equal(props.w1, 0.96, "the most recent window");
    assert.equal(props.w2, 0.96, "the window before it");
    assert.equal(props.sent, false);
  });

  it("sends exactly one email when the last 10 are 70% and the 10 before are 78%", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await requestsAt(s, id, 20, 0.5, RUN - DAY);
    await requestsAt(s, id, 10, 0.78, RUN - 15 * 60_000);
    await requestsAt(s, id, 10, 0.7, RUN - 15 * 60_000 + 10 * 60_000);

    await daily(s);

    assert.equal(c1Sent(s).length, 1);
  });

  it("sends nothing when the older window is at 84% (both windows must be under 80%)", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await requestsAt(s, id, 20, 0.5, RUN - DAY);
    await requestsAt(s, id, 10, 0.84, RUN - 15 * 60_000);
    await requestsAt(s, id, 10, 0.7, RUN - 15 * 60_000 + 10 * 60_000);

    await daily(s);

    assert.equal(c1Sent(s).length, 0);
  });

  it("sends nothing with 25 requests all at 50% cached (under 30 requests)", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id, 2_500_000, 0.5, 25);

    await daily(s);

    assert.equal(c1Sent(s).length, 0);
  });

  it("sends nothing with 30 requests and both windows under 80% when only 1 whole UTC day is left", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);

    await daily(s, SATURDAY);

    assert.equal(c1Sent(s).length, 0);
  });

  it("doesn't run with fewer than 2 whole UTC days left in the week", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);

    await daily(s, SATURDAY);

    assert.equal(c1Sent(s).length, 0);
  });

  it("fires on the last-20 windows alone, not on a fraction of the plan's budget (ENG-665)", async () => {
    // 5M real at 75% burned ~13% of Starter's budget under the old rule and was never emailed.
    const s = await world();
    const id = await idWithVariant(s, "email", 6000);
    await subscribe(s, id, "starter");
    await week(s, id);
    await daily(s);
    assert.equal(c1Sent(s).length, 1, "Starter at 75%: early, not at the end of the week");
  });

  it("leaves Plus and Max out while the ENG-514 no-cap test runs", async () => {
    const s = await world();
    const ids = [await idWithVariant(s, "email", 7000)];
    await subscribe(s, ids[0]!, "plus");
    await week(s, ids[0]!, 30_000_000);

    await daily(s);

    assert.equal(c1Sent(s).length, 0);
    assert.equal(events(s, "c1_assigned").length, 0);
  });

  it("blocks a second email for 4 weeks", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);
    await s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare(
      "INSERT INTO user_emails (github_id, kind, period, status, attempts, day, claimed_at, sent_at) VALUES (?, 'c1_low_cache', 'old', 'sent', 1, ?, ?, ?)",
    ).run(id, Math.floor((RUN - 10 * DAY) / DAY), RUN - 10 * DAY, RUN - 10 * DAY);

    await daily(s);

    assert.equal(c1Sent(s).length, 0);
    assert.equal(events(s, "c1_assigned").length, 0, "not assigned again");
    assert.equal(events(s, "low_cache_check").length, 0, "the query never returned it");
  });

  it("leaves out admins, internal service accounts, unsubscribed people and people with no email", async () => {
    const s = await world();
    const admin = ADMIN_ID;
    const internal = 8001;
    const stopped = 8002;
    const noEmail = 8003;
    for (const id of [internal, stopped, noEmail]) await person(s, id, id === noEmail ? null : `u${id}@example.com`);
    await s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (?, 'agent', ?, 1)").run(internal, RUN);
    await s.directory().setEmailStop(stopped);
    for (const id of [admin, internal, stopped]) await week(s, id);

    await daily(s);

    for (const id of [admin, internal, stopped, noEmail]) {
      assert.equal(c1Sent(s).filter((call) => (call.body.to as string[])[0] === `u${id}@example.com`).length, 0, `${id} left out`);
      assert.equal(events(s, "c1_assigned").filter((row) => row.account === id).length, 0, `${id} not assigned`);
    }
  });

  it("a second run on the same account sends nothing more (one email per account ever)", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);

    await daily(s);
    await daily(s, RUN + 60_000);

    assert.equal(c1Sent(s).length, 1);
    assert.equal(c1Rows(s).length, 1);
    assert.equal(events(s, "c1_assigned").length, 1);
  });

  it("writes one low_cache_check per evaluated account, with index, w1, w2 and sent (ENG-676)", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);

    await daily(s);

    const rows = events(s, "low_cache_check");
    assert.equal(rows.length, 1, "one check for the one account the query returned");
    assert.equal(rows[0]!.account, id);
    assert.deepEqual(propsOf(rows[0]!), { index: 30, w1: 0.75, w2: 0.75, sent: true });
  });

  it("records sent=false for a week that does not qualify", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id, 5_000_000, 0.8);

    await daily(s);

    assert.equal(c1Sent(s).length, 0, "80% is at the line");
    const rows = events(s, "low_cache_check");
    assert.equal(rows.length, 1);
    assert.deepEqual(propsOf(rows[0]!), { index: 30, w1: 0.8, w2: 0.8, sent: false });
  });

  it("sends at 79% in both windows and not at 81%", async () => {
    const low = await world();
    const lowId = await idWithVariant(low, "email", 5000);
    await week(low, lowId, 5_000_000, 0.79);
    await daily(low);
    assert.equal(c1Sent(low).length, 1, "79% is under the line");
    assert.equal(propsOf(events(low, "low_cache_check")[0]!).sent, true);

    const high = await world();
    const highId = await idWithVariant(high, "email", 5000);
    await week(high, highId, 5_000_000, 0.81);
    await daily(high);
    assert.equal(c1Sent(high).length, 0, "81% is over the line");
    assert.equal(propsOf(events(high, "low_cache_check")[0]!).sent, false);
  });

  it("sends a 300K-token week with two low windows: there is no token floor", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id, 300_000, 0.5);

    await daily(s);

    assert.equal(c1Sent(s).length, 1);
    assert.equal(propsOf(events(s, "low_cache_check")[0]!).index, 30);
  });

  it("skips an account that already got free_tip this week (ENG-676)", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);
    await s.namespaces.DIRECTORY!.instances.get("directory")!.state.db.prepare(
      "INSERT INTO user_emails (github_id, kind, period, status, attempts, day, claimed_at, sent_at) VALUES (?, 'free_tip', ?, 'sent', 1, ?, ?, ?)",
    ).run(id, String(WEEK), Math.floor(RUN / DAY), RUN - 3_600_000, RUN - 3_600_000);

    await daily(s);

    assert.equal(c1Sent(s).length, 0, "free_tip already went this week");
    assert.equal(c1Rows(s).length, 0);
    const rows = events(s, "low_cache_check");
    assert.equal(rows.length, 1, "still evaluated, and recorded");
    assert.equal(propsOf(rows[0]!).sent, false);
  });
});

describe("c1_low_cache: the dry run", () => {
  it("lists who it would email, sends nothing and records nothing, with the flag off", async () => {
    const s = await world({ LOW_CACHE_WARNING: "false" });
    const emailId = await idWithVariant(s, "email", 5000);
    const controlId = await idWithVariant(s, "control", 5000);
    await week(s, emailId);
    await week(s, controlId);

    const response = await s.request("GET", "/admin/emails/low-cache", { headers: { cookie: await adminCookie(s) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { on: boolean; count: number; emailCount: number; controlCount: number; candidates: Array<{ githubId: number; variant: string; cacheSharePct: number }> };
    assert.equal(body.on, false);
    assert.equal(body.count, 2);
    assert.equal(body.emailCount, 2, "no holdout");
    assert.equal(body.controlCount, 0);
    assert.deepEqual(body.candidates.map((row) => row.githubId).sort(), [emailId, controlId].sort());
    assert.equal(body.candidates.find((row) => row.githubId === controlId)!.variant, "email");
    assert.equal(body.candidates.find((row) => row.githubId === emailId)!.cacheSharePct, 75);

    assert.equal(s.calls.resend.length, 0, "nothing sent");
    assert.equal(c1Rows(s).length, 0, "nothing recorded");
    assert.equal(events(s, "c1_assigned").length, 0);
  });
});

describe("c1_low_cache: POST /admin/low-cache/run (ENG-665)", () => {
  it("sends now, replies with counts, and never claims the same account twice", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    const paid = await idWithVariant(s, "email", 7000);
    await subscribe(s, paid, "plus");
    await week(s, id);
    await week(s, paid, 30_000_000);
    // Not signed in as an admin without the cookie.
    const refused = await s.request("POST", "/admin/low-cache/run");
    assert.notEqual(refused.status, 200, "admin only");
    assert.equal(c1Sent(s).length, 0);

    const first = await s.request("POST", "/admin/low-cache/run", { headers: { cookie: await adminCookie(s) } });
    assert.equal(first.status, 200, await first.clone().text());
    const body = (await first.json()) as Record<string, number>;
    assert.equal(body.sent, 1, "Free emailed now, no wait for 01:00 UTC");
    assert.equal(body.notCovered, 1, "Plus is out of scope");
    assert.equal(c1Sent(s).length, 1);
    assert.equal(c1Rows(s).length, 1);

    const second = await s.request("POST", "/admin/low-cache/run", { headers: { cookie: await adminCookie(s) } });
    const again = (await second.json()) as Record<string, number>;
    assert.equal(again.sent, 0, "claimed once: the 4-week cooldown holds inside the same run too");
    assert.equal(c1Sent(s).length, 1);
  });

  it("sends nothing while the flag is off", async () => {
    const s = await world({ LOW_CACHE_WARNING: "false" });
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);
    const response = await s.request("POST", "/admin/low-cache/run", { headers: { cookie: await adminCookie(s) } });
    assert.equal(response.status, 200);
    assert.equal(c1Sent(s).length, 0);
  });
});

describe("c1_low_cache: config", () => {
  it("is off by default and on through LOW_CACHE_WARNING", () => {
    assert.equal(readFreeConfig(BASE).lowCacheWarning, false);
    assert.equal(readFreeConfig({ ...BASE, LOW_CACHE_WARNING: "true" }).lowCacheWarning, true);
  });

  it("due when a 10-request boundary has both adjacent windows of 10 under 80%, with 30+ requests (ENG-665/676)", () => {
    const config = { ...PLAN_DEFAULTS, ...FREE_PLAN_DEFAULTS, cachedTokenWeight: 0.02 };
    const starter = lowCacheStarterBudget({ [PLAN_MODEL_KEYS.deepseek]: 3_540_000 }, undefined, config);
    assert.deepEqual(starter, { budgetCounted: 4_273_333, usedCounted: 3_540_000 });
    const usage = (requests: number, recent: number, previous: number, days = 2) => ({
      promptTokens: 3_000_000,
      cachedTokens: 2_250_000,
      completionTokens: 0,
      days,
      requests,
      windows: [
        { promptTokens: 0, cachedTokens: 0 }, // block 0 (requests 1-10): never judged alone
        { promptTokens: 1_000_000, cachedTokens: Math.round(1_000_000 * previous) },
        { promptTokens: 1_000_000, cachedTokens: Math.round(1_000_000 * recent) },
      ],
    });
    const due = (requests: number, recent: number, previous: number, daysLeft = 4): boolean => lowCacheDue({ usage: usage(requests, recent, previous), budgetCounted: starter.budgetCounted, daysLeft });
    assert.equal(due(30, 0.7, 0.78), true, "both windows under 80%");
    assert.equal(due(30, 0.7, 0.7999), true, "just under 80%");
    assert.equal(due(30, 0.7, 0.8), false, "older window at 80% is at the line");
    assert.equal(due(30, 0.8, 0.7), false, "recent window at 80% is at the line");
    assert.equal(due(29, 0.7, 0.7), false, "under 30 requests");
    assert.equal(due(30, 0.7, 0.7, 1), false, "fewer than 2 whole UTC days left");
    const w = (share: number) => ({ promptTokens: 100, cachedTokens: Math.round(100 * share) });
    const zero = { promptTokens: 0, cachedTokens: 0 };
    assert.equal(lowCacheWindowsDue({ requests: 30, windows: [zero, w(0.7), w(0.78)], days: 2, daysLeft: 4 }), true);
    assert.equal(lowCacheWindowsDue({ requests: 30, windows: [zero, w(0.7), w(0.78)], days: 1, daysLeft: 4 }), false, "one UTC day");
    // ENG-676 (Amos): every boundary from request 30 counts, not just the latest 20. Cold at
    // 11-20 + 21-30, then warm 31-50: the earlier boundary still fires.
    assert.equal(lowCacheWindowsDue({ requests: 50, windows: [zero, w(0.7), w(0.78), w(0.96), w(0.97)], days: 2, daysLeft: 4 }), true, "cold stretch then warm requests");
    // Only 1-20 (boundary 20) cold is not enough: request 1-10 are cold for everyone.
    assert.equal(lowCacheWindowsDue({ requests: 40, windows: [w(0.6), w(0.7), w(0.9), w(0.96)], days: 2, daysLeft: 4 }), false, "boundary 20 is not judged");
    // A gap (incomplete block placeholder) breaks the pair: blocks 1 and 3 are not adjacent windows.
    assert.equal(lowCacheWindowsDue({ requests: 35, windows: [zero, w(0.7), zero, w(0.7)], days: 2, daysLeft: 4 }), false, "incomplete block breaks the pair");
    // Free uses the same rule on the account's own week, and needs a model it has a Free cap for.
    const free = (recent: number, previous: number, models: Array<{ model: string; promptTokens: number; cachedTokens: number }> = [{ model: PLAN_MODEL_KEYS.deepseek, promptTokens: 1_000_000, cachedTokens: 700_000 }]): boolean => lowCacheFreeDue({ ...usage(30, recent, previous), models }, config, 4);
    assert.equal(free(0.7, 0.7), true, "70%");
    assert.equal(free(0.8, 0.7), false, "80%");
    assert.equal(free(0.7, 0.7, [{ model: "some/other-model", promptTokens: 1_000_000, cachedTokens: 700_000 }]), false);
  });

  it("counts the counted budget at the live weight", () => {
    assert.equal(countedLimit(10_000_000, 0.02), 641_000);
    assert.equal(countedLimit(66_666_667, 0.02), 4_273_333);
    assert.equal(accountObjectName(2 ** 50 + 5), `acct:${2 ** 50 + 5}`);
    assert.equal(WEEK, Date.parse("2026-12-14T00:00:00Z"));
  });
});

describe("c1_low_cache: ENG-1179 bounded tick", () => {
  // Node's sqlite compares some 15-digit integer bindings as REAL against the integer column
  // (1800000000000 > 1797382800000), so these tests tick at an hour-aligned time: TRUN is
  // 02:00 UTC on Wed 16 Dec (the daily low-cache pass owns the 01:05-01:15 UTC window since
  // ENG-1180, so ticks here stay clear of it).
  const TRUN = Date.parse("2026-12-16T02:00:00Z");

  /**
   * 30 requests at 75% cached over two UTC days with the 30th at `end`: 15 at 00:10..00:24 UTC
   * on Tue 15 Dec and 15 ending at `end` (on Wed 16 Dec), inside the week (Mon 14 Dec onward).
   */
  async function history(s: Service, id: number, end: number): Promise<void> {
    await requestsAt(s, id, 15, 0.75, Date.parse("2026-12-15T00:10:00Z"));
    await requestsAt(s, id, 15, 0.75, end - 14 * 60_000);
  }

  it("lowCacheTickDueSince is false when nobody newly crossed 30 requests, true when one does", async () => {
    const s = await world();
    const a = await idWithVariant(s, "email", 6000);
    const b = await idWithVariant(s, "email", 6100);
    // a has 30 requests before the first tick, the last 1 minute before it; b has 29 (its last
    // was hours earlier, so only a is in the tick's 15-minute window).
    await history(s, a, TRUN - 60_000);
    await requestsAt(s, b, 13, 0.75, Date.parse("2026-12-15T00:10:00Z"));
    await requestsAt(s, b, 16, 0.75, TRUN - 5 * 3_600_000 - 15 * 60_000);
    const dir = s.directory();
    assert.equal(await dir.lowCacheTickAt(), null, "no tick recorded yet");
    // Before any tick (no saved tick time) the window starts at the week start: a crossed 30.
    assert.equal(await dir.lowCacheTickDueSince({ weekFrom: WEEK, weekTo: TRUN + 1, since: WEEK }), true, "a crossed 30 this week");
    await tick(s, TRUN);
    assert.equal(c1Sent(s).length, 1, "the first tick emailed a");
    assert.equal(await dir.lowCacheTickAt(), TRUN, "the tick saved its time");
    // No new requests: nobody newly crossed 30 since the last tick, so the next tick does no
    // candidate query and sends nothing; it still saves its time.
    assert.equal(await dir.lowCacheTickDueSince({ weekFrom: WEEK, weekTo: TRUN + 10 * 60_000 + 1, since: TRUN }), false, "nothing new crossed 30");
    await tick(s, TRUN + 10 * 60_000);
    assert.equal(c1Sent(s).length, 1, "the gated tick sent nothing");
    assert.equal(await dir.lowCacheTickAt(), TRUN + 10 * 60_000, "the gated tick still saved its time");
    // b's 30th request brings it to 30: the tick is due again, and the next tick emails it.
    await usage(s, b, TRUN + 15 * 60_000, 100_000, 75_000);
    assert.equal(await dir.lowCacheTickDueSince({ weekFrom: WEEK, weekTo: TRUN + 20 * 60_000 + 1, since: TRUN + 10 * 60_000 }), true, "b newly crossed 30");
    await tick(s, TRUN + 20 * 60_000);
    assert.deepEqual(c1Sent(s).map((call) => String((call.body.to as string[])[0])), [`u${a}@example.com`, `u${b}@example.com`], "the third tick emailed b");
  });

  it("emails an account that crosses 30 requests between tick 1 and tick 2", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 6200);
    // 29 requests before tick 1 (14 + 15), the last 1 minute before it, spread over two UTC days:
    // under the 30-request rule, so no email.
    await requestsAt(s, id, 14, 0.75, Date.parse("2026-12-15T00:10:00Z"));
    await requestsAt(s, id, 15, 0.75, TRUN - 29 * 60_000);
    await tick(s, TRUN);
    assert.equal(c1Sent(s).length, 0, "29 requests: not emailed at tick 1");
    // The 30th request lands 5 minutes later, inside the tick 2 active window.
    await usage(s, id, TRUN + 5 * 60_000, 100_000, 75_000);
    await tick(s, TRUN + 10 * 60_000);
    assert.equal(c1Sent(s).length, 1, "the 30th request is emailed at tick 2");
  });

  it("the tick emails only accounts with a request in its 15-minute window; a quiet account is caught by the bounded daily pass only if it was active in that window, else by its next request's tick (ENG-1180)", async () => {
    const s = await world();
    const active = await idWithVariant(s, "email", 6050);
    const late = await idWithVariant(s, "email", 6150);
    const early = await idWithVariant(s, "email", 6200);
    const quiet = await idWithVariant(s, "email", 6400);
    // All four have 30 requests at 75% cached over two UTC days.
    // `early` and `quiet` crossed 30 on Mon 14 Dec 23:10 and have had no request for more than a
    // day: two UTC days (Mon 14 Dec 00:10 and 23:10). Since ENG-1180 the daily pass is bounded
    // to the last 15 minutes like the tick, so neither the tick nor the daily pass scans them
    // (an account that crossed 30 and went quiet is not revisited unless it newly crosses 30 in
    // a tick window, or is active in the 01:05 daily pass window).
    for (const id of [early, quiet]) {
      await requestsAt(s, id, 15, 0.75, Date.parse("2026-12-14T00:10:00Z"));
      await requestsAt(s, id, 15, 0.75, Date.parse("2026-12-15T00:10:00Z"));
    }
    // `active` makes its 30th request 1 minute before tick 1 (inside the tick's 15-minute
    // window); `late` makes its 30th 1 minute before tick 2.
    await history(s, active, TRUN - 60_000);
    // `late` has 29 requests on Tue 15 Dec and crosses 30 with one request 5 minutes before
    // tick 2 (inside tick 2's 15-minute window), so only tick 2 can judge it.
    await requestsAt(s, late, 29, 0.75, Date.parse("2026-12-15T00:10:00Z"));
    await usage(s, late, TRUN + 10 * 60_000 - 5 * 60_000, 100_000, 75_000);

    await tick(s, TRUN);
    assert.deepEqual(c1Sent(s).map((call) => String((call.body.to as string[])[0])), [`u${active}@example.com`], "tick 1 emails only the account with a request in its 15-minute window");

    await tick(s, TRUN + 10 * 60_000);
    assert.deepEqual(
      c1Sent(s).map((call) => String((call.body.to as string[])[0])),
      [`u${active}@example.com`, `u${late}@example.com`],
      "tick 2 emails the account that newly crossed 30 and is active; early and quiet are not in any tick's window",
    );

    // The daily pass at TRUN + 10m (02:00 UTC) is not in its 01:05-01:15 UTC window, and after
    // the move it no longer runs the unbounded full-week query: early and quiet stay unemailed.
    await daily(s, TRUN + 10 * 60_000);
    assert.deepEqual(
      c1Sent(s).map((call) => String((call.body.to as string[])[0])),
      [`u${active}@example.com`, `u${late}@example.com`],
      "the bounded daily pass does not scan the quiet accounts",
    );
    // A quiet account whose next request makes it newly cross 30 inside a tick window is judged
    // by that tick (lowCacheTickDueSince gates the heavy query on a new crossing, ENG-1179).
    const fresh = await idWithVariant(s, "email", 6500);
    await history(s, fresh, TRUN + 20 * 60_000 + 30_000);
    await tick(s, TRUN + 30 * 60_000);
    assert.ok(c1Sent(s).some((call) => String((call.body.to as string[])[0]) === `u${fresh}@example.com`), "a new crossing in the tick window is caught by that tick");
  });

  it("lowCacheCandidates with activeSince returns the same rows as the full query for the active accounts", async () => {
    const s = await world();
    const active = await idWithVariant(s, "email", 6500);
    const quiet = await idWithVariant(s, "email", 6600);
    await history(s, active, TRUN - 60_000);
    await requestsAt(s, quiet, 15, 0.75, Date.parse("2026-12-14T00:10:00Z"));
    await requestsAt(s, quiet, 15, 0.75, Date.parse("2026-12-15T00:10:00Z"));
    const dir = s.directory();
    const base = {
      weekFrom: WEEK,
      weekTo: TRUN + 1,
      cooldownDay: Math.floor(TRUN / DAY) - 28,
      period: String(WEEK),
      models: [MODEL],
      adminIds: [ADMIN_ID],
      includeAdmins: false,
      minRequests: 30,
    };
    const full = await dir.lowCacheCandidates(base);
    const bounded = await dir.lowCacheCandidates({ ...base, activeSince: TRUN - 15 * 60_000 });
    const fullActive = full.filter((row: { githubId: number }) => row.githubId === active);
    assert.equal(full.length, 2, "the full query returns both accounts");
    assert.deepEqual(bounded, fullActive, "activeSince returns exactly the active account's row");
  });

  it("lowCacheTickDueSince is false when many accounts have full week history but none has a request since the last tick", async () => {
    const s = await world();
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push(await idWithVariant(s, "email", 6700 + i * 100));
    // Every account has 30 requests at 75% cached over two UTC days, all before TRUN: full week
    // history, but no request at or after `since` (TRUN).
    for (const id of ids) await history(s, id, TRUN - 60_000);
    const dir = s.directory();
    assert.equal(await dir.lowCacheTickDueSince({ weekFrom: WEEK, weekTo: TRUN + 10 * 60_000 + 1, since: TRUN }), false, "no account has a request since the last tick");
    // The positive case still holds: with `since` at the week start, every account crossed 30.
    assert.equal(await dir.lowCacheTickDueSince({ weekFrom: WEEK, weekTo: TRUN + 10 * 60_000 + 1, since: WEEK }), true, "all five crossed 30 this week");
  });
});

describe("c1_low_cache: daily pass moved off the 01:00 UTC digest cron (ENG-1180)", () => {
  const RUN_0100 = Date.parse("2026-12-16T01:00:00Z");
  const RUN_0105 = Date.parse("2026-12-16T01:05:00Z");
  const RUN_0115 = Date.parse("2026-12-16T01:15:00Z");

  it("the 01:00 UTC digest cron sends no low-cache email; the 01:05 UTC tick runs the daily pass once", async () => {
    const s = await world();
    const quiet = await idWithVariant(s, "email", 6800);
    // 30 requests at 75% cached over two UTC days, the second day's 15 requests at 00:45-00:59
    // UTC: the 01:05 UTC daily pass (bounded to the last 15 minutes, 00:50-01:05) sees them.
    await week(s, quiet);

    // The digest cron alone (01:00 UTC): it used to run the heavy lowCacheCandidates call in the
    // same Directory call; since ENG-1180 it no longer sends the low-cache email.
    s.clock.now = RUN_0100;
    await (s.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: DIGEST_CRON, scheduledTime: RUN_0100 }, s.env as never);
    assert.equal(c1Sent(s).length, 0, "the digest cron sends no low-cache email");

    // 01:05 UTC tick: the bounded daily pass catches the account whose last requests are in its
    // 00:50-01:05 window.
    await tick(s, RUN_0105);
    assert.deepEqual(c1Sent(s).map((call) => String((call.body.to as string[])[0])), [`u${quiet}@example.com`], "the 01:05 tick runs the daily pass");

    // 01:15 UTC tick: the daily pass already ran today; its gate holds even for another quiet account.
    const quiet2 = await idWithVariant(s, "email", 6800 + 100);
    await week(s, quiet2);
    await tick(s, RUN_0115);
    assert.equal(c1Sent(s).length, 1, "the daily pass runs once a day");
  });

  it("lowCacheDailyAt records the 01:00 UTC run and gates the second call", async () => {
    const s = await world();
    const dir = s.directory();
    assert.equal(await dir.lowCacheDailyAt(), null, "no daily pass recorded yet");
    await daily(s, RUN_0100);
    assert.equal(await dir.lowCacheDailyAt(), RUN_0100, "the daily pass recorded its 01:00 UTC run");
  });
});
