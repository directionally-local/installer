import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accountObjectName } from "../src/accounts.js";
import { readFreeConfig } from "../src/config.js";
import { policyOf } from "../src/queue.js";
import { PLAN_DEFAULTS, PLAN_MODEL_KEYS, countedLimit } from "../src/plans.js";
import { lowCacheDue, lowCacheFreeDue, lowCacheStarterBudget } from "../src/c1.js";
import { FREE_PLAN_DEFAULTS } from "../src/free-plan.js";
import { weekStart } from "../src/week.js";
import { ADMIN_ID, MODEL, createService, type Service } from "./harness.js";
import { PAID_VARS } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

// After the harness: app.js loads cloudflare:workers, which the harness resolves.
const { DIGEST_CRON } = await import("../src/app.js");

/**
 * Experiment C1: the low-cache warning email (c1_low_cache). Free and Starter accounts whose
 * week-to-date cache-miss cost is at least 20% of their weekly budget, with 1M+ real tokens on
 * 2+ UTC days and 2+ UTC days left, are assigned 50/50 from sha256("c1:"+id); the email arm gets
 * Nicole's email (pending Sina's approval), the control gets no email. Dark until the
 * lowCacheWarning setting is on.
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

/** Nicole's copy, verbatim (user-emails.ts c1_low_cache), before the utm tags. */
const COPY = `hello,
hope you're well.

this week {cache}% of what you sent was cached (most users are around 96%), so your weekly tokens go about {x}x faster than planned.

3 things that help:
- keep to 1 session per task instead of starting a new one each time
- run /compact sooner, and keep each message lean
- in scripts, keep the start of the prompt the same and put the changing part at the end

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

/**
 * A week of usage at `share` cache: 5M prompt tokens for the default, split over two UTC days
 * (Tuesday and Wednesday), so it clears the 2-day rule. 5M at 90% costs 269.5K counted in
 * cache-miss, over Free's 20% of 641K; Starter's budget (4.27M counted) needs more.
 */
async function week(s: Service, githubId: number, prompt = 5_000_000, share = 0.9): Promise<void> {
  const first = Math.round(prompt * 0.6);
  await usage(s, githubId, RUN - DAY, first, Math.round(first * share));
  await usage(s, githubId, RUN - 3_600_000, prompt - first, Math.round((prompt - first) * share));
}

/** Makes the account a paying subscriber on `tier`. */
async function subscribe(s: Service, githubId: number, tier: "starter" | "plus" | "max"): Promise<void> {
  // A real upgrade starts on the Free plan and keeps its freePlan mark, so keep it here too.
  await s.account(githubId).startFreePlan(RUN - 2 * DAY);
  await s.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: RUN + 60 * DAY, eventAt: 1 });
  assert.equal(await s.account(githubId).setPlanTier(tier), true);
}

/** The daily run. */
async function daily(s: Service, at = RUN): Promise<void> {
  s.clock.now = at;
  await (s.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: DIGEST_CRON, scheduledTime: at }, s.env as never);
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
  it("emails an eligible Free account once, with Nicole's copy filled in", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);

    await daily(s);

    assert.equal(c1Sent(s).length, 1, "one email");
    const call = c1Sent(s)[0]!;
    assert.equal(String((call.body.to as string[])[0]), `u${id}@example.com`);
    assert.equal(String(call.body.subject), "your tokens are going 1.8x faster than they should");
    const text = String(call.body.text);
    const expected = COPY.replace("{cache}", "90").replace("{x}", "1.8").replace("https://dl.new/usage", "https://dl.new/usage?utm_source=email&utm_medium=email&utm_campaign=c1_low_cache");
    assert.ok(text.startsWith(expected), text.split("\n")[0]);
    assert.match(text, /90% of what you sent was cached/);
    assert.match(text, /about 1\.8x faster than planned/);
    assert.match(text, /utm_campaign=c1_low_cache/);
    assert.equal(String(call.body.reply_to), "sina.m@directionallylocal.com");

    assert.equal(c1Rows(s).length, 1, "one user_emails row");
    assert.equal(String(c1Rows(s)[0]!.status), "sent");
    const assigned = events(s, "c1_assigned");
    assert.equal(assigned.length, 1);
    // budgetUsedPct reads the account meter; these requests went into the Directory log directly,
    // so it is 0 here (lowCacheBudget is unit-tested below on the real numbers).
    assert.deepEqual(propsOf(assigned[0]!), { variant: "email", cacheShare: 0.9, budgetUsedPct: 0 });
    assert.equal(events(s, "c1_sent").length, 1);
  });

  it("gives the control no email and no user_emails row, only the assignment", async () => {
    const s = await world();
    const id = await idWithVariant(s, "control", 5000);
    await week(s, id);

    await daily(s);

    assert.equal(c1Sent(s).length, 0, "no email");
    assert.equal(c1Rows(s).length, 0, "no row");
    const assigned = events(s, "c1_assigned");
    assert.equal(assigned.length, 1);
    assert.equal(propsOf(assigned[0]!).variant, "control");
  });

  it("sends and records nothing while the flag is off", async () => {
    const s = await world({ LOW_CACHE_WARNING: "false" });
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);

    await daily(s);

    assert.equal(c1Sent(s).length, 0);
    assert.equal(c1Rows(s).length, 0);
    assert.equal(events(s, "c1_assigned").length, 0);
  });

  it("doesn't count a user already at the 95.5% plan mix", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id, 5_000_000, 0.955);

    await daily(s);

    assert.equal(c1Sent(s).length, 0, "cache-miss cost is zero at the plan mix");
  });

  it("leaves out a week under 1M real tokens, even with a large cache-miss cost", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id, 500_000, 0.2);

    await daily(s);

    assert.equal(c1Sent(s).length, 0);
  });

  it("leaves out usage that all landed on one UTC day", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    // Both records on Wednesday, not Tuesday and Wednesday.
    await usage(s, id, RUN - 30 * 60_000, 3_000_000, 2_700_000);
    await usage(s, id, RUN - 10 * 60_000, 2_000_000, 1_800_000);

    await daily(s);

    assert.equal(c1Sent(s).length, 0);
  });

  it("doesn't run with fewer than 2 whole UTC days left in the week", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);

    await daily(s, SATURDAY);

    assert.equal(c1Sent(s).length, 0);
  });

  it("measures the cache-miss cost against the plan's own budget", async () => {
    const freeWorld = await world();
    const freeId = await idWithVariant(freeWorld, "email", 6000);
    await week(freeWorld, freeId);
    await daily(freeWorld);
    assert.equal(c1Sent(freeWorld).length, 1, "Free: 269.5K is over 20% of ~641K");

    // The same 10M week is only 13% of Starter's ~4.27M counted budget: no email.
    const starterSmall = await world();
    const starterSmallId = await idWithVariant(starterSmall, "email", 6000);
    await subscribe(starterSmall, starterSmallId, "starter");
    await week(starterSmall, starterSmallId);
    await daily(starterSmall);
    assert.equal(c1Sent(starterSmall).length, 0, "Starter: under 20% of its budget");

    // Four times the volume clears Starter's 20%, and the arm is a Starter arm.
    const starterBig = await world();
    const starterBigId = await idWithVariant(starterBig, "email", 6000);
    await subscribe(starterBig, starterBigId, "starter");
    await week(starterBig, starterBigId, 30_000_000);
    await daily(starterBig);
    assert.equal(c1Sent(starterBig).length, 1, "Starter: 1.6M is over 20% of ~4.27M");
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

  it("emails an account once, even across two daily runs", async () => {
    const s = await world();
    const id = await idWithVariant(s, "email", 5000);
    await week(s, id);

    await daily(s);
    await daily(s, RUN + 60_000);

    assert.equal(c1Sent(s).length, 1);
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
    assert.equal(body.emailCount, 1);
    assert.equal(body.controlCount, 1);
    assert.deepEqual(body.candidates.map((row) => row.githubId).sort(), [emailId, controlId].sort());
    assert.equal(body.candidates.find((row) => row.githubId === emailId)!.variant, "email");
    assert.equal(body.candidates.find((row) => row.githubId === emailId)!.cacheSharePct, 90);

    assert.equal(s.calls.resend.length, 0, "nothing sent");
    assert.equal(c1Rows(s).length, 0, "nothing recorded");
    assert.equal(events(s, "c1_assigned").length, 0);
  });
});

describe("c1_low_cache: config", () => {
  it("is off by default and on through LOW_CACHE_WARNING", () => {
    assert.equal(readFreeConfig(BASE).lowCacheWarning, false);
    assert.equal(readFreeConfig({ ...BASE, LOW_CACHE_WARNING: "true" }).lowCacheWarning, true);
  });

  it("measures the draw and the budget in counted tokens", () => {
    const config = { ...PLAN_DEFAULTS, ...FREE_PLAN_DEFAULTS, cachedTokenWeight: 0.02 };
    const starter = lowCacheStarterBudget({ [PLAN_MODEL_KEYS.deepseek]: 3_540_000 }, undefined, config);
    assert.deepEqual(starter, { budgetCounted: 4_273_333, usedCounted: 3_540_000 });
    // 269.5K cache-miss is under 20% of Starter's 4.27M shared budget.
    const usage = { promptTokens: 5_000_000, cachedTokens: 4_500_000, completionTokens: 0, days: 2 };
    assert.equal(lowCacheDue({ usage, budgetCounted: starter.budgetCounted, cachedTokenWeight: 0.02, daysLeft: 4 }), false);
    // Free is per model: 60.8K of cache-miss is over 20% of GLM's 192.3K cap, but under 20% of
    // DeepSeek's 641K, so the model decides.
    const miss = { promptTokens: 1_000_000, cachedTokens: 893_000, completionTokens: 0, days: 2 };
    assert.equal(lowCacheFreeDue({ ...miss, models: [{ model: PLAN_MODEL_KEYS.glm, promptTokens: 1_000_000, cachedTokens: 893_000 }] }, config, 4), true);
    assert.equal(lowCacheFreeDue({ ...miss, models: [{ model: PLAN_MODEL_KEYS.deepseek, promptTokens: 1_000_000, cachedTokens: 893_000 }] }, config, 4), false);
  });

  it("counts the counted budget at the live weight", () => {
    assert.equal(countedLimit(10_000_000, 0.02), 641_000);
    assert.equal(countedLimit(66_666_667, 0.02), 4_273_333);
    assert.equal(accountObjectName(2 ** 50 + 5), `acct:${2 ** 50 + 5}`);
    assert.equal(WEEK, Date.parse("2026-12-14T00:00:00Z"));
  });
});
