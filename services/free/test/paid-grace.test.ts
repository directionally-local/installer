import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS, PRICES, webhook } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { freePlanCountedLimit } from "../src/free-plan.js";
import { weekStart } from "../src/week.js";
// After the harness: account-object.js loads cloudflare:workers, which the harness resolves.
const { PRO_GRACE_MS } = await import("../src/account-object.js");

/**
 * ENG-872: a failed renewal (Sina, 22 Dec 15:05 SGT). The paid plan stays on for 3 days after
 * period_end (PRO_GRACE_MS), then the account is on the Free plan while Stripe keeps retrying
 * (Smart Retries, 8 attempts over 2 weeks); a later payment restores the paid plan, and Stripe's
 * unpaid/canceled status ends it at once. A subscription ending at its period end gets 0 grace.
 */

const DAY_MS = 86_400_000;
const RETRY_WINDOW_MS = 14 * DAY_MS;
const KIMI = "moonshotai/kimi-k3.1-pro";

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ...vars }, { userEmail: true, email: true });
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, plan: "starter" | "plus" | "max" = "starter", email = "pat@example.com") {
  const session = await buy(service, stripe, plan, email);
  const signedIn = await emailSignIn(service, email, session.id);
  return { session, signedIn, account: parseAccountId(signedIn.account.accountId)!, token: signedIn.token };
}

function accountObject(service: Service, account: number): any {
  return (service.namespaces.ACCOUNT as any).getByName(`acct:${account}`);
}

function makeKey(service: Service, token: string, name = "cc") {
  return service.request("POST", "/web/api-keys", { token, body: { name }, headers: { origin: "https://dl.new" } });
}

function chat(service: Service, key: string, model = MODEL) {
  return service.request("POST", "/v1/chat/completions", { token: key, body: { model, messages: [{ role: "user", content: "hello" }] } });
}

/** The account's own SQLite database (the harness's FakeState); call after accountObject(). */
function accountDb(service: Service, account: number): DatabaseSync {
  return (service.namespaces.ACCOUNT as any).instances.get(`acct:${account}`).state.db as DatabaseSync;
}

/** The Free plan's default weekly cap (10M real at 95.5% caching) in counted tokens: 641,000. */
const FREE_LIMIT = freePlanCountedLimit({ freePlanWeeklyRealTokens: 10_000_000, cachedTokenWeight: 0.02 });
/** 50M real tokens at the plan mix, in counted tokens, as a paying account's heavy week uses. */
const PAID_50M_COUNTED = Math.round(50_000_000 * 0.0641);

function seedWeek(db: DatabaseSync, week: number, counted: number) {
  db.prepare("INSERT OR REPLACE INTO model_usage (week_start, model, counted, prompt, cached, output, requests, failovers, cost_usd, trial_counted) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0.5, 0)").run(week, MODEL, counted, 50_000_000, 47_750_000, 300_000);
  db.prepare("INSERT OR REPLACE INTO budget_usage (week_start, model, units) VALUES (?, ?, ?)").run(week, MODEL, 123);
  db.prepare("INSERT OR REPLACE INTO plan_cost_usage (week_start, real_tokens, usd) VALUES (?, ?, ?)").run(week, 50_000_000, 1.5);
}

function renewalInvoice(session: { customer: string | null }, sub: { id: string; metadata: Record<string, string>; current_period_end: number }, id: string, price: string, amount = 700) {
  return {
    id,
    customer: session.customer,
    billing_reason: "subscription_cycle",
    total_excluding_tax: amount,
    parent: { subscription_details: { subscription: sub.id, metadata: sub.metadata } },
    lines: { data: [{ price: { id: price }, amount, period: { end: sub.current_period_end + 30 * 86_400 } }] },
  };
}

/** A failed renewal at period end: the invoice.payment_failed webhook lands. Returns the invoice and period end (ms). */
async function failRenewal(service: Service, session: { customer: string | null }, sub: any, id: string) {
  const invoice = renewalInvoice(session, sub, id, PRICES.starter);
  assert.equal((await webhook(service, "invoice.payment_failed", invoice)).body.outcome, "plan_past_due");
  return { invoice, periodEndMs: sub.current_period_end * 1000 };
}

describe("past_due access grace (ENG-872)", () => {
  it("PRO_GRACE_MS is 3 days", () => {
    assert.equal(PRO_GRACE_MS, 3 * DAY_MS);
  });

  it("a failed renewal keeps the paid plan for 3 days, then the account is on the Free plan while Stripe retries", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on" });
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const { periodEndMs } = await failRenewal(service, session, sub, "in_grace");

    // Day 0 and day 3: the paid plan is still on.
    assert.equal(await person.paidPlan(service.clock.now), "starter", "day 0: the plan is on");
    service.clock.now = periodEndMs + 3 * DAY_MS - 60_000;
    assert.equal(await person.paidPlan(service.clock.now), "starter", "day 3 (1 minute before the grace ends): the plan is on");
    assert.equal(await person.lapsedFree(service.clock.now), false);

    // Past the 3-day grace: the paid plan is off, and the account is on the Free plan.
    service.clock.now = periodEndMs + PRO_GRACE_MS + 60_000;
    assert.equal(await person.paidPlan(service.clock.now), null, "past the 3-day grace: the paid plan is off");
    assert.equal(await person.lapsedFree(service.clock.now), true, "the account lapsed to the Free plan while Stripe retries");

    // Day 13 (still inside the 14-day retry window): still on Free, not paid.
    service.clock.now = periodEndMs + 13 * DAY_MS;
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.equal(await person.lapsedFree(service.clock.now), true);

    // The 14-day retry window ends: the lapse is over too (no Free-from-lapse past it).
    service.clock.now = periodEndMs + RETRY_WINDOW_MS + 60_000;
    assert.equal(await person.lapsedFree(service.clock.now), false);
    assert.equal(await person.paidPlan(service.clock.now), null);
  });

  it("a late retry payment (day 10) restores the paid plan and ends the Free lapse", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on" });
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const { invoice, periodEndMs } = await failRenewal(service, session, sub, "in_late");

    service.clock.now = periodEndMs + 10 * DAY_MS;
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.equal(await person.lapsedFree(service.clock.now), true);

    assert.equal((await webhook(service, "invoice.paid", invoice)).body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "starter", "a payment on day 10 restores the plan");
    assert.equal(await person.lapsedFree(service.clock.now), false, "the Free lapse ends when the payment lands");
    const billing = await person.billing();
    assert.equal(billing.proState, "active");
    assert.equal(billing.paymentFailed, false);
  });

  it("a past_due renewal paid again inside the 3-day grace stays on without a gap", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const invoice = renewalInvoice(session, sub, "in_grace_again", PRICES.starter);
    assert.equal((await webhook(service, "invoice.payment_failed", invoice)).body.outcome, "plan_past_due");
    const periodEndMs = sub.current_period_end * 1000;
    service.clock.now = periodEndMs + PRO_GRACE_MS - 60_000;
    assert.equal((await webhook(service, "invoice.paid", invoice)).body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "starter");
    assert.equal(await person.lapsedFree(service.clock.now), false);
    assert.equal((await person.billing()).paymentFailed, false);
  });

  it("a subscription Stripe marks unpaid ends access at once", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    sub.status = "unpaid";
    assert.equal((await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(sub))).body.outcome, "plan_canceled");
    assert.equal(await person.paidPlan(service.clock.now), null);
    assert.equal(await person.lapsedFree(service.clock.now), false);
  });

  it("cancel_at_period_end ends the plan at the period end with no grace", async () => {
    const { service, stripe } = await world();
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    sub.cancel_at_period_end = true;
    sub.status = "active";
    await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(sub));
    const periodEndMs = sub.current_period_end * 1000;
    service.clock.now = periodEndMs + 60_000;
    assert.equal(await person.paidPlan(service.clock.now), null, "no grace after a deliberate cancellation");
    assert.equal(await person.lapsedFree(service.clock.now), false, "a cancelled subscription is not a dunning lapse");
  });

  it("on the Free lapse the account is served as Free: DeepSeek only, Kimi falls back to DeepSeek", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" });
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const { session, account, token } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const made = await makeKey(service, token);
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    const { periodEndMs } = await failRenewal(service, session, sub, "in_serve");

    service.clock.now = periodEndMs + PRO_GRACE_MS + 60_000;
    const kimi = await chat(service, key, KIMI);
    assert.equal(kimi.status, 200, await kimi.clone().text());
    assert.match(kimi.headers.get("x-dl-notice") ?? "", /isn't on the Free plan\. Now using DeepSeek V4\.1 Flash 1214\./);
    await service.settle();
    const deepseek = await chat(service, key);
    assert.equal(deepseek.status, 200, await deepseek.clone().text());
  });

  it("a lapsed account gets its own fresh Free allowance: pre-lapse paid usage never refuses it, and lapse usage never touches the paid week", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" });
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const { session, account, token } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const made = await makeKey(service, token);
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    const { periodEndMs } = await failRenewal(service, session, sub, "in_lapse_meter");

    const lapseStart = periodEndMs + PRO_GRACE_MS;
    service.clock.now = lapseStart + 60_000;
    const week = weekStart(service.clock.now);
    const db = accountDb(service, account);
    // 50M real tokens of paid-week usage (plus budget and cost-guard usage) before the card failed.
    seedWeek(db, week, PAID_50M_COUNTED);
    assert.ok(PAID_50M_COUNTED > FREE_LIMIT, "the paid week is far past the Free cap");

    // planState.counted is the lapse counter (fresh at 0), not the paid week's 50M.
    const state = await person.planState(service.clock.now, [MODEL]);
    assert.equal(state.tier, "none");
    assert.equal(state.freePlan, true);
    assert.equal(state.lapseStart, lapseStart);
    assert.equal(state.counted[MODEL], 0, "the lapse starts its own Free allowance fresh");

    // DeepSeek is served (200), never refused at the Free cap by the pre-lapse paid usage.
    const deepseek = await chat(service, key);
    assert.equal(deepseek.status, 200, await deepseek.clone().text());
    await service.settle();
    // Kimi falls back to DeepSeek with the Free notice, held to the same lapse counter.
    const kimi = await chat(service, key, KIMI);
    assert.equal(kimi.status, 200, await kimi.clone().text());
    assert.match(kimi.headers.get("x-dl-notice") ?? "", /isn't on the Free plan\. Now using DeepSeek V4\.1 Flash 1214\./);
    await service.settle();

    // The usage is on the lapse counter only; the paid week's meter, budget and cost guard are
    // exactly what they were before the lapse.
    const lapseRow = db.prepare("SELECT SUM(counted) AS counted, SUM(requests) AS requests FROM lapse_usage WHERE lapse_start = ? AND week_start = ?").get(lapseStart, week) as { counted: number; requests: number };
    assert.ok(lapseRow.counted > 0, "lapse usage recorded in the lapse meter");
    assert.equal(lapseRow.requests, 2);
    const paidRow = db.prepare("SELECT counted FROM model_usage WHERE week_start = ? AND model = ?").get(week, MODEL) as { counted: number };
    assert.equal(paidRow.counted, PAID_50M_COUNTED, "lapse usage never lands on the paid week's meter");
    assert.equal((db.prepare("SELECT units FROM budget_usage WHERE week_start = ? AND model = ?").get(week, MODEL) as { units: number }).units, 123, "the paid budget is untouched");
    assert.equal((db.prepare("SELECT real_tokens FROM plan_cost_usage WHERE week_start = ?").get(week) as { real_tokens: number }).real_tokens, 50_000_000, "the paid cost guard is untouched");

    // The pages show the lapse counter while lapsed (/web/usage and /web/account).
    const stateAfter = await person.planState(service.clock.now, [MODEL]);
    assert.equal(stateAfter.counted[MODEL], lapseRow.counted);
    // Web sessions last 7 days; sign in again after the week of grace so both pages are reachable.
    const web = (await emailSignIn(service, "pat@example.com")).token;
    const usage = (await (await service.request("GET", "/web/usage", { token: web, headers: DL })).json()) as any;
    assert.equal(usage.freePlan?.plan, "free");
    assert.equal(usage.freePlan.countedUsed, lapseRow.counted);
    assert.equal(usage.totals.requests, 2);
    assert.equal(usage.models[0].countedTokens, lapseRow.counted);
    const accountView = (await (await service.request("GET", "/web/account", { token: web, headers: DL })).json()) as any;
    assert.equal(accountView.freePlan?.plan, "free");
    assert.equal(accountView.freePlan.countedUsed, lapseRow.counted);
  });

  it("the Free cap during the lapse is enforced on the lapse counter only", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on" });
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const { session, account, token } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const made = await makeKey(service, token);
    const key = ((await made.json()) as { key: string }).key;
    const { periodEndMs } = await failRenewal(service, session, sub, "in_lapse_cap");

    const lapseStart = periodEndMs + PRO_GRACE_MS;
    service.clock.now = lapseStart + 60_000;
    const week = weekStart(service.clock.now);
    const db = accountDb(service, account);
    // The paid week is over the Free cap, and would refuse the request if the cap read it.
    seedWeek(db, week, FREE_LIMIT * 5);
    // One counted token left on the lapse counter: served, and its usage takes it over the cap.
    db.prepare("INSERT INTO lapse_usage (lapse_start, week_start, model, counted, requests) VALUES (?, ?, ?, ?, 1)").run(lapseStart, week, MODEL, FREE_LIMIT - 1);

    const first = await chat(service, key);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    const refused = await chat(service, key);
    assert.equal(refused.status, 402);
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "free_plan_limit");
    // Only the lapse counter moved; the paid week is still exactly as seeded.
    assert.equal((db.prepare("SELECT counted FROM model_usage WHERE week_start = ? AND model = ?").get(week, MODEL) as { counted: number }).counted, FREE_LIMIT * 5);
    const lapseCounted = (db.prepare("SELECT counted FROM lapse_usage WHERE lapse_start = ? AND week_start = ? AND model = ?").get(lapseStart, week, MODEL) as { counted: number }).counted;
    assert.ok(lapseCounted > FREE_LIMIT, "the lapse counter is what reached the cap");
    assert.equal((await person.planState(service.clock.now, [MODEL])).counted[MODEL], lapseCounted);
  });

  it("a day-10 restore resumes the paid plan on the pre-lapse paid-week meter only", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on" });
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const { session, account, token } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const made = await makeKey(service, token);
    const key = ((await made.json()) as { key: string }).key;
    const { invoice, periodEndMs } = await failRenewal(service, session, sub, "in_restore");

    const lapseStart = periodEndMs + PRO_GRACE_MS;
    service.clock.now = lapseStart + 60_000;
    const lapseWeek = weekStart(service.clock.now);
    const db = accountDb(service, account);
    seedWeek(db, lapseWeek, PAID_50M_COUNTED);

    // Use Free during the lapse.
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();

    // Pay on day 10: the paid plan returns and the lapse ends.
    service.clock.now = periodEndMs + 10 * DAY_MS;
    assert.equal((await webhook(service, "invoice.paid", invoice)).body.outcome, "plan_active");
    assert.equal(await person.paidPlan(service.clock.now), "starter", "the plan is restored on day 10");
    assert.equal(await person.lapsedFree(service.clock.now), false, "the lapse is over");
    assert.equal(await person.trialAccess(service.clock.now), false, "trialAccess covers the lapse only");

    // The paid week's meter holds the pre-lapse paid usage only: no lapse request was written there.
    const total = (db.prepare("SELECT SUM(counted) AS counted FROM model_usage").get() as { counted: number }).counted;
    assert.equal(total, PAID_50M_COUNTED, "model_usage is the pre-lapse paid usage only");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM model_usage WHERE week_start = ?").get(weekStart(service.clock.now)) as { n: number }).n, 0, "the restored week starts clean");
    assert.equal((await person.planState(service.clock.now, [MODEL])).counted[MODEL], 0, "the paid week meter after restore is the pre-lapse paid usage only");

    // A paid request after the restore lands on the paid week's meter (and not the lapse meter).
    const lapseBefore = (db.prepare("SELECT SUM(counted) AS counted FROM lapse_usage").get() as { counted: number }).counted;
    assert.equal((await chat(service, key)).status, 200);
    await service.settle();
    const paidWeekNow = (db.prepare("SELECT counted FROM model_usage WHERE week_start = ? AND model = ?").get(weekStart(service.clock.now), MODEL) as { counted: number }).counted;
    assert.ok(paidWeekNow > 0, "the restored paid request is on the paid meter");
    assert.equal((db.prepare("SELECT SUM(counted) AS counted FROM lapse_usage").get() as { counted: number }).counted, lapseBefore, "the lapse meter is unchanged after restore");
  });

  it("a lapsed account is treated as on Free for trialAccess, CLI sign-in approval, key creation and key listing", async () => {
    // Tool keys off and a small per-account limit: only a lapsed account treated as Free (paid)
    // can create a dl_sk key and list the paid key limit.
    const { service, stripe } = await world({ FREE_PLAN: "on", TOOL_KEYS: "off", TOOL_KEYS_MAX: "2" });
    const { session, account, token } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const made = await makeKey(service, token, "first");
    assert.equal(made.status, 201, await made.clone().text());
    const { periodEndMs } = await failRenewal(service, session, sub, "in_access");

    // In the 3-day grace the paid plan is still on; trialAccess is the no-plan Free path, so false.
    service.clock.now = periodEndMs + 60_000;
    assert.equal(await person.paidPlan(service.clock.now), "starter");
    assert.equal(await person.trialAccess(service.clock.now), false);

    // Lapsed: trialAccess is true, so key creation, key listing and CLI sign-in approval treat it as Free.
    service.clock.now = periodEndMs + PRO_GRACE_MS + 60_000;
    assert.equal(await person.trialAccess(service.clock.now), true, "trialAccess includes the lapse");
    const web = (await emailSignIn(service, "pat@example.com")).token;
    const second = await makeKey(service, web, "second");
    assert.equal(second.status, 201, await second.clone().text());
    const listed = (await (await service.request("GET", "/web/api-keys", { token: web, headers: DL })).json()) as { keys: unknown[]; max: number };
    assert.equal(listed.keys.length, 2);
    assert.equal(listed.max, 10, "the paid tool-key limit while lapsed (not the Free account's 2)");
    const start = (await (await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName: "box" } })).json()) as any;
    const approved = await service.request("POST", `/web/cli-login/${start.userCode}/approve`, { token: web, headers: DL });
    assert.equal(approved.status, 200, await approved.clone().text());
  });

  it("the lapse is account-level: an active row with a retrying second subscription stays paid and never reads the lapse meter", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on" });
    // First subscription: Plus, active (30 days from now).
    const plus = await buy(service, stripe, "plus");
    const signedIn = await emailSignIn(service, "pat@example.com", plus.id);
    const account = parseAccountId(signedIn.account.accountId)!;
    // Second subscription: Starter on the same account.
    const started = await service.request("POST", "/web/checkout/plan", { token: signedIn.token, body: { plan: "starter" }, headers: DL });
    assert.equal(started.status, 200, await started.clone().text());
    const starter = stripe.pay(((await started.json()) as { sessionId: string }).sessionId, "pat@example.com");
    const claim = await service.request("POST", "/web/checkout/claim", { token: signedIn.token, body: { sessionId: starter.id }, headers: DL });
    assert.equal(claim.status, 200, await claim.clone().text());
    const person = accountObject(service, account);
    const starterSub = stripe.subscriptions.get(starter.subscription!)!;
    const plusSub = stripe.subscriptions.get(plus.subscription!)!;

    // The Starter renewal fails: past_due from its period end.
    const failed = await webhook(service, "invoice.payment_failed", renewalInvoice(starter, starterSub, "in_two_rows", PRICES.starter));
    assert.equal(failed.body.outcome, "plan_past_due");
    // Both renewals now fall due: the Plus row is still active inside its own 3-day grace, while
    // the Starter row is past its grace and Stripe keeps retrying it.
    const failedEnd = starterSub.current_period_end;
    const retryAt = (failedEnd + 4 * 86_400 + 60 * 60) * 1000;
    for (const sub of [...stripe.subscriptions.values()]) {
      if (sub.id === starterSub.id) {
        sub.status = "past_due";
        sub.current_period_end = failedEnd;
      }
    }
    service.clock.now = retryAt;
    // The Plus subscription's renewal is due: its period ends (active; inside the 3-day grace).
    plusSub.current_period_end = failedEnd + 4 * 86_400;
    await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(plusSub));
    await webhook(service, "customer.subscription.updated", stripe.subscriptionObject(starterSub));
    const db = accountDb(service, account);
    const week = weekStart(retryAt);
    seedWeek(db, week, PAID_50M_COUNTED);
    db.prepare("INSERT INTO lapse_usage (lapse_start, week_start, model, counted, requests) VALUES (?, ?, ?, ?, 1)").run((failedEnd + 3 * 86_400) * 1000, week, MODEL, 12_345);

    // The account is still paying: the starter row is retrying, but the plus row is on.
    const state = await person.planState(retryAt, [MODEL]);
    assert.equal(state.lapseStart, null, "no lapse while another subscription row is on");
    assert.equal(await person.lapsedFree(retryAt), false);
    assert.equal(state.tier, "plus", "the on plan is the tier");
    assert.equal(state.freePlan, false);
    assert.equal(state.counted[MODEL], PAID_50M_COUNTED, "counted is the paid week's counter, never the lapse counter");
    const meters = await person.meters(retryAt);
    assert.equal(JSON.stringify(meters).includes("12345"), false, "the meters snapshot is not the lapse meter");
    assert.equal(((meters as any).models ?? []).find((row: any) => row.model === MODEL)?.counted, PAID_50M_COUNTED, "meters() is the paid week's snapshot");

    // Once the Plus row is past its own grace too, nothing holds the account on: it lapses.
    service.clock.now = (failedEnd + 8 * 86_400) * 1000;
    const later = await person.planState(service.clock.now, [MODEL]);
    assert.ok(later.lapseStart !== null, "with every row retrying past grace the account is on the Free lapse");
    assert.equal(later.tier, "none");
    assert.equal(later.freePlan, true);
    assert.equal(later.counted[MODEL], 12_345, "the lapse counter is read once lapsed");
  });

  it("a team seat keeps a retrying subscription from lapsing the account", async () => {
    const { service, stripe } = await world({ FREE_PLAN: "on" });
    const { session, account } = await paidAccount(service, stripe);
    const sub = stripe.subscriptions.get(session.subscription!)!;
    const person = accountObject(service, account);
    const { periodEndMs } = await failRenewal(service, session, sub, "in_team_seat");

    const at = periodEndMs + PRO_GRACE_MS + 60_000;
    service.clock.now = at;
    const db = accountDb(service, account);
    seedWeek(db, weekStart(at), PAID_50M_COUNTED);
    await person.setTeamSeat({ teamId: "team_seat_test", tier: "team" });
    const state = await person.planState(at, [MODEL]);
    assert.equal(state.lapseStart, null, "a team seat holds: no lapse");
    assert.equal(await person.lapsedFree(at), false);
    assert.equal(state.tier, "team");
    assert.equal(state.freePlan, false);
    assert.equal(state.counted[MODEL], PAID_50M_COUNTED, "the paid week's counter, not the lapse counter");
    const meters = await person.meters(at);
    assert.equal(((meters as any).models ?? []).find((row: any) => row.model === MODEL)?.counted, PAID_50M_COUNTED, "meters() is the account's own paid week, not an empty lapse snapshot");
  });
});
