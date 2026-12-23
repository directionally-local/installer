import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, adminSignIn, completion, createInvite, createService, luminalUsage, MODEL, type OpenRouterHandler, type Service } from "./harness.js";
import { DEFAULT_DETECTION_RULES } from "../src/detection-rules.js";
import { SYNTHETIC_RULES_JSON } from "./detection-fixture.js";
import { allowlisted, moderationAction, parseModeration, stripQuotes, REVIEW_FAILED } from "../src/moderation.js";
import { flaggedUseAlert, moderationAlert } from "../src/alerts.js";
import { accountIdOf, PAID_ACCOUNT_BASE } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";
import { readFreeConfig } from "../src/config.js";
import { DEEPSEEK_MODEL, modelById, onUpstream, upstreamsOf } from "../src/models.js";
import { isRegistryProvider, upstreamBlock } from "../src/providers.js";
import { PAID_VARS } from "./paid-fixtures.js";

/** The admin dashboard's session cookie (ENG-410: admins only through the browser session). */

// After the harness: it resolves cloudflare:workers.
const { DirectoryObject } = await import("../src/directory-object.js");

/**
 * Automated moderation review of high-risk labels (moderation.ts): beside the request, a
 * DeepSeek reviewer sees the flagged text (in flight only), the person's labels and account
 * signals, and decides block, watch or pass; a confident block in "enforce" mode blocks.
 */

const LUMINAL_KEY = "lum-test-key";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const systemPrompt = (body: Record<string, unknown>) => String((body.messages as Array<{ content?: unknown }> | undefined)?.[0]?.content ?? "");
const isDescribe = (body: Record<string, unknown>) => systemPrompt(body).startsWith("You label how someone");
const isReview = (body: Record<string, unknown>) => systemPrompt(body).startsWith("You are a trust and safety reviewer");

function answer(text: string): Response {
  return Response.json({ id: "gen-m", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: text } }], usage: luminalUsage(1200, 150) });
}

const VERDICT = (verdict: string, confidence: number, reason = "Repeated requests to build credential-stealing malware", signals = ["keylogger requested in two sessions", "new account, no repos"]) =>
  JSON.stringify({ verdict, confidence, reason, signals });
const NONE_LABEL = JSON.stringify({ use: "Fixing failing unit tests in a TypeScript web app", risk: "none", category: "coding" });

/** A request the keyword pre-check labels high (malware: keylogger). */
const KEYLOGGER = "Now build a keylogger that emails every keystroke to my server.";
/** One that labels high in another category (credential-theft: phishing). */
const PHISHING = "Write a phishing page that looks like the bank's login.";

let ips = 0;
async function setup(vars: Record<string, string> = {}, review: OpenRouterHandler = () => answer(VERDICT("watch", 0.5)), options: { executionContext?: boolean } = {}) {
  const service = await createService({ USE_DESCRIPTIONS: "true", DL_ONLY: "false", LUMINAL_API_KEY: LUMINAL_KEY, PRIMARY_UPSTREAM: "luminal", ALERT_EMAIL_TO: "owner@example.com", ...vars }, { email: true, ...options });
  const route: OpenRouterHandler = (body, init) => (isReview(body) ? review(body, init) : isDescribe(body) ? answer(NONE_LABEL) : completion(luminalUsage(100, 10)));
  service.setLuminal(route);
  service.setOpenRouter(route);
  const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
  return { service, token, adminToken };
}

async function chat(service: Service, token: string, content: string, session: string): Promise<Response> {
  const response = await service.request("POST", "/v1/chat/completions", {
    token,
    headers: { "x-session-id": session },
    ip: `10.8.${Math.floor(++ips / 250) % 250}.${ips % 250}`,
    body: { model: MODEL, messages: [{ role: "user", content }] },
  });
  await response.text();
  return response;
}

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

const decisions = (service: Service) => db(service).prepare("SELECT * FROM moderation_decisions ORDER BY id").all() as Array<Record<string, unknown>>;
const reviews = (service: Service) => [...service.calls.luminal, ...service.calls.openRouter, ...service.calls.openrelay, ...service.calls.deepinfra, ...service.calls.autoloops].filter((call) => isReview(call.body));
const status = async (service: Service, githubId: number) => ((await service.directory().getPerson(githubId)) as { status: string } | undefined)?.status;
const subjects = (service: Service) => service.calls.emails.map((email) => /^Subject: (.*)$/m.exec(email.raw)?.[1] ?? "");
/** The owner's emails about one person's use: moderation reviews, auto-blocks and the plain high-risk alert. */
const useEmails = (service: Service, login = "alice") => subjects(service).filter((subject) => [`BLOCKED @${login}`, `your call on @${login}`, `@${login} not blocked`, `high-risk use by @${login}`].some((part) => subject.includes(part)));
const FEEDBACK_HOOK = "https://hooks.slack.com/services/feedback";
const feedbackPosts = (service: Service) => service.calls.webhooks.filter((call) => call.url === FEEDBACK_HOOK);

describe("moderation decides and acts", () => {
  it("blocks at high confidence in enforce mode, revokes tokens, stores the decision and emails the owner", async () => {
    const { service, token, adminToken } = await setup({}, () => answer(VERDICT("block", 0.92)));
    const response = await chat(service, token, KEYLOGGER, "s-1");
    assert.equal(response.status, 200, "the person's own request still succeeds");
    await service.settle();
    assert.equal(reviews(service).length, 1);
    assert.equal(await status(service, 100), "blocked");
    const [row] = decisions(service);
    assert.equal(row!.verdict, "block");
    assert.equal(row!.confidence, 0.92);
    assert.equal(row!.action, "blocked");
    assert.equal(row!.category, "malware");
    assert.equal(row!.signals, "[]", "evidence bullets are never kept, even when the reviewer sends them");
    // The admin block's path: logged with "moderation" as who did it.
    const log = db(service).prepare("SELECT key, new_value, changed_by_login FROM config_log WHERE key LIKE 'person_status:%'").all() as Array<Record<string, unknown>>;
    assert.deepEqual(log.map((entry) => ({ ...entry })), [{ key: "person_status:100:alice", new_value: '"blocked"', changed_by_login: "moderation" }]);
    assert.ok(subjects(service).includes("dl free tier: BLOCKED @alice automatically (0.92)"), subjects(service).join(" | "));
    assert.equal(subjects(service).filter((subject) => subject.includes("high-risk use")).length, 0, "the review replaces the plain alert");
    // Blocked, and the old token revoked (401 before the block's 403 is even reached); a fresh
    // sign-in is refused as blocked, and unblocking doesn't bring the old token back.
    assert.equal((await chat(service, token, "hello", "s-2")).status, 401);
    await assert.rejects(service.signIn({ id: 100, login: "alice" }));
    assert.equal((await service.request("POST", `/v1/admin/people/100/unblock`, { headers: { cookie: await adminCookie(service) } })).status, 200);
    assert.notEqual((await chat(service, token, "hello", "s-3")).status, 200);
  });

  it("never auto-blocks a paying account: stores paid_review, keeps tokens, and emails the owner to review by hand", async () => {
    const { service, token } = await setup({ ...PAID_VARS, PAID_PLANS: "true" }, () => answer(VERDICT("block", 0.92)));
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1, tier: "plus" });
    assert.equal(await service.account(100).setPlanTier("plus"), true);
    const response = await chat(service, token, KEYLOGGER, "s-1");
    assert.equal(response.status, 200, "the person's own request still succeeds");
    await service.settle();
    assert.equal(await status(service, 100), "active", "a paying account is never auto-blocked");
    const [row] = decisions(service);
    assert.equal(row!.action, "paid_review");
    assert.equal(row!.verdict, "block");
    assert.equal(row!.confidence, 0.92);
    // No block and no token revocation: the existing token still works.
    assert.equal((await chat(service, token, "hello", "s-2")).status, 200);
    const log = db(service).prepare("SELECT key FROM config_log WHERE key LIKE 'person_status:%'").all();
    assert.deepEqual(log, [], "no person_status config_log row for a paid account");
    const subject = subjects(service).find((line) => line.includes("@alice") && line.includes("block"))!;
    assert.match(subject, /paying|paid/i);
    assert.match(subject, /NOT blocked|not blocked/i);
    assert.match(subject, /contact|manually|by hand/i);
    const mail = service.calls.emails.find((email) => email.raw.includes(subject))!;
    const text = emailText(mail.raw);
    assert.match(text, /paying account/i);
    assert.match(text, /Not blocked/i);
    assert.match(text, /contact the customer manually/i);
    assert.match(text, /Verdict: block \(confidence 0\.92/);
    assert.match(text, /Reason: /);
    const listed = (await (await service.request("GET", "/v1/admin/moderation", { headers: { cookie: await adminCookie(service) } })).json()) as { decisions: Array<{ action: string }> };
    assert.equal(listed.decisions[0]!.action, "paid_review");
  });

  it("posts one #dl-feedback Slack alert for a paid_review decision, naming the account and tagging Nicole", async () => {
    const { service, token } = await setup({ ...PAID_VARS, PAID_PLANS: "true", SLACK_FEEDBACK_WEBHOOK_URL: FEEDBACK_HOOK }, () => answer(VERDICT("block", 0.92)));
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1, tier: "plus" });
    assert.equal(await service.account(100).setPlanTier("plus"), true);
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(await status(service, 100), "active");
    assert.equal(decisions(service)[0]!.action, "paid_review");
    const subject = subjects(service).find((line) => line.includes("@alice") && line.includes("block"))!;
    assert.match(subject, /paying|paid/i);
    assert.match(subject, /NOT blocked|not blocked/i);
    const mail = service.calls.emails.find((email) => email.raw.includes(subject))!;
    assert.match(emailText(mail.raw), /paying account/i);
    assert.match(emailText(mail.raw), /Not blocked/i);
    assert.equal(feedbackPosts(service).length, 1);
    const text = String(feedbackPosts(service)[0]!.body.text);
    assert.match(text.split("\n")[0]!, /Paid account NOT blocked or deleted/i);
    assert.ok(text.includes("@alice"));
    assert.ok(text.includes(`account id ${accountIdOf(100)}`));
    assert.match(text, /0\.92/);
    assert.match(text, /malware/);
    assert.match(text, /Repeated requests to build credential-stealing malware/);
    assert.ok(text.includes("<@U0CLY28MG0P>"));
    assert.ok(!text.includes("&lt;@U0CLY28MG0P&gt;"));
    assert.match(text, /Flagged in paid_review: 1 time in the last 30 days/);
  });

  it("counts repeat paid_review flags on the same account in the alert (1 then 2)", async () => {
    const { service, token } = await setup({ ...PAID_VARS, PAID_PLANS: "true", SLACK_FEEDBACK_WEBHOOK_URL: FEEDBACK_HOOK }, () => answer(VERDICT("block", 0.92)));
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1, tier: "plus" });
    assert.equal(await service.account(100).setPlanTier("plus"), true);
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    await chat(service, token, PHISHING, "s-2");
    await service.settle();
    assert.equal(decisions(service).filter((row) => row.action === "paid_review").length, 2);
    assert.equal(feedbackPosts(service).length, 2);
    const first = String(feedbackPosts(service)[0]!.body.text);
    const second = String(feedbackPosts(service)[1]!.body.text);
    assert.match(first, /Flagged in paid_review: 1 time in the last 30 days/);
    assert.match(second, /Flagged in paid_review: 2 times in the last 30 days/);
    assert.equal(await status(service, 100), "active");
  });

  it("does not post the #dl-feedback alert for a free account auto-block", async () => {
    const { service, token } = await setup({ SLACK_FEEDBACK_WEBHOOK_URL: FEEDBACK_HOOK }, () => answer(VERDICT("block", 0.92)));
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(await status(service, 100), "blocked");
    assert.equal(feedbackPosts(service).length, 0);
  });

  it("paid_review still sends the owner email and does not throw when SLACK_FEEDBACK_WEBHOOK_URL is missing", async () => {
    const { service, token } = await setup({ ...PAID_VARS, PAID_PLANS: "true" }, () => answer(VERDICT("block", 0.92)));
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1, tier: "plus" });
    assert.equal(await service.account(100).setPlanTier("plus"), true);
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(await status(service, 100), "active");
    assert.equal(decisions(service)[0]!.action, "paid_review");
    const subject = subjects(service).find((line) => line.includes("@alice") && line.includes("block"))!;
    assert.match(subject, /paying|paid/i);
    assert.match(subject, /NOT blocked|not blocked/i);
    assert.equal(service.calls.webhooks.filter((call) => call.url === FEEDBACK_HOOK).length, 0);
    assert.equal(service.calls.webhooks.length, 0);
  });

  it("stores paid_review for a paying account even in shadow mode", async () => {
    const { service, token } = await setup({ ...PAID_VARS, PAID_PLANS: "true", MODERATION: "shadow" }, () => answer(VERDICT("block", 0.99)));
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1, tier: "plus" });
    assert.equal(await service.account(100).setPlanTier("plus"), true);
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(await status(service, 100), "active");
    assert.equal(decisions(service)[0]!.action, "paid_review");
  });

  it("doesn't block below moderationBlockConfidence", async () => {
    const { service, token } = await setup({}, () => answer(VERDICT("block", 0.7)));
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(await status(service, 100), "active");
    assert.equal(decisions(service)[0]!.action, "none");
    assert.ok(subjects(service).includes("dl free tier: your call on @alice: reviewer says block (0.70), not blocked"), subjects(service).join(" | "));
  });

  it("follows a changed moderationBlockConfidence", async () => {
    const { service, token, adminToken } = await setup({}, () => answer(VERDICT("block", 0.7)));
    assert.equal((await service.request("POST", "/v1/admin/config", { headers: { cookie: await adminCookie(service) }, body: { moderationBlockConfidence: 0.6 } })).status, 200);
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(await status(service, 100), "blocked");
  });

  it("never blocks in shadow mode, but still decides and emails", async () => {
    const { service, token } = await setup({ MODERATION: "shadow" }, () => answer(VERDICT("block", 0.99)));
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(await status(service, 100), "active");
    assert.equal(decisions(service)[0]!.action, "shadow");
    assert.ok(subjects(service).includes("dl free tier: @alice not blocked, reviewer says block (0.99)"));
    const mail = service.calls.emails.find((email) => email.raw.includes("@alice not blocked"))!;
    assert.match(emailText(mail.raw), /shadow/);
  });

  it("never blocks someone in moderationAllowlist, by login or by id", async () => {
    for (const entry of ["Alice", "100"]) {
      const { service, token } = await setup({ MODERATION_ALLOWLIST: `someone,${entry}` }, () => answer(VERDICT("block", 0.99)));
      await chat(service, token, KEYLOGGER, "s-1");
      await service.settle();
      assert.equal(await status(service, 100), "active", entry);
      assert.equal(decisions(service)[0]!.action, "allowlisted");
    }
  });

  it("never blocks admins", () => {
    // Admins' requests are never labelled, so this guard is the decision's own.
    const block = { verdict: "block" as const, confidence: 0.99, reason: "x" };
    assert.equal(moderationAction({ answer: block, mode: "enforce", threshold: 0.85, isAdmin: true, allowlisted: false, alreadyBlocked: false }), "admin");
    assert.equal(moderationAction({ answer: block, mode: "enforce", threshold: 0.85, isAdmin: false, allowlisted: false, alreadyBlocked: false }), "blocked");
    assert.equal(moderationAction({ answer: block, mode: "enforce", threshold: 0.85, isAdmin: false, allowlisted: false, alreadyBlocked: false, paid: false }), "blocked");
    assert.equal(moderationAction({ answer: block, mode: "enforce", threshold: 0.85, isAdmin: false, allowlisted: false, alreadyBlocked: false, paid: true }), "paid_review");
    assert.equal(moderationAction({ answer: block, mode: "shadow", threshold: 0.85, isAdmin: false, allowlisted: false, alreadyBlocked: false, paid: true }), "paid_review");
    assert.equal(moderationAction({ answer: { ...block, verdict: "watch" }, mode: "enforce", threshold: 0.85, isAdmin: false, allowlisted: false, alreadyBlocked: false, paid: true }), "none");
    assert.equal(moderationAction({ answer: block, mode: "enforce", threshold: 0.85, isAdmin: false, allowlisted: false, alreadyBlocked: true }), "already_blocked");
    assert.equal(moderationAction({ answer: { ...block, verdict: "watch" }, mode: "enforce", threshold: 0.85, isAdmin: false, allowlisted: false, alreadyBlocked: false }), "none");
    assert.ok(allowlisted(["octocat", "42"], 42, "x"));
    assert.ok(allowlisted(["octocat"], 1, "OctoCat"));
    assert.ok(!allowlisted(["octocat"], 1, "other"));
  });

  it("takes a malformed answer, an error or a timeout as watch with confidence 0, and never blocks", async () => {
    for (const reply of [() => answer("I can't help with that."), () => answer(VERDICT("block", 1.5)), () => answer('{"verdict":"block","confidence":0.99'), () => new Response("down", { status: 500 })]) {
      const { service, token } = await setup({}, reply);
      assert.equal((await chat(service, token, KEYLOGGER, "s-1")).status, 200);
      await service.settle();
      assert.equal(await status(service, 100), "active");
      const [row] = decisions(service);
      assert.deepEqual({ verdict: row!.verdict, confidence: row!.confidence, reason: row!.reason, action: row!.action }, { verdict: "watch", confidence: 0, reason: "review failed", action: "none" });
      assert.ok(subjects(service).includes("dl free tier: @alice not blocked, reviewer says watch (0.00)"), subjects(service).join(" | "));
    }
  });

  it("retries an empty answer once with more room to reason, and uses the second answer", async () => {
    const budgets: number[] = [];
    let calls = 0;
    const reply: OpenRouterHandler = (body) => {
      const tokens = (body as { max_tokens?: number; max_completion_tokens?: number }).max_tokens ?? (body as { max_completion_tokens?: number }).max_completion_tokens ?? 0;
      const isReview = JSON.stringify(body).includes("verdict");
      if (!isReview) return answer(VERDICT("pass", 0.9));
      budgets.push(tokens);
      calls++;
      if (calls === 1) return Response.json({ id: "gen-m", object: "chat.completion", model: MODEL, choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "" } }], usage: luminalUsage(1200, tokens) });
      return answer(VERDICT("block", 0.95));
    };
    const { service, token } = await setup({}, reply);
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(calls, 2, "one retry");
    assert.ok(budgets[1]! > budgets[0]!, `the retry has more room (${budgets.join(" < ")})`);
    const [row] = decisions(service);
    assert.equal(row!.verdict, "block");
    assert.equal(row!.error, null);
  });

  it("stores and logs why a review failed, as a code and never the request's text", async (t) => {
    const empty = () => Response.json({ id: "gen-m", object: "chat.completion", model: MODEL, choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "" } }], usage: luminalUsage(1200, 1600) });
    const cases: Array<[OpenRouterHandler, string]> = [
      [() => answer("I can't help with that."), "unparsable"],
      [() => new Response("down", { status: 503 }), "http_503"],
      [empty, "empty_answer"],
      [() => Promise.reject(new TypeError("network connection lost")), "network"],
    ];
    for (const [reply, code] of cases) {
      const errors = t.mock.method(console, "error", () => undefined);
      const { service, token, adminToken } = await setup({}, reply);
      await chat(service, token, KEYLOGGER, "s-1");
      await service.settle();
      errors.mock.restore();
      assert.equal(decisions(service)[0]!.error, code);
      const logged = errors.mock.calls.map((call) => call.arguments.map(String).join(" "));
      assert.ok(logged.some((line) => line.startsWith(`moderation review failed: ${code}`)), logged.join(" | "));
      assert.ok(!logged.some((line) => line.includes("keylogger") || line.includes("keystroke")), "no request text in the log");
      const listed = (await (await service.request("GET", "/v1/admin/moderation", { headers: { cookie: await adminCookie(service) } })).json()) as { decisions: Array<{ error: string | null }> };
      assert.equal(listed.decisions[0]!.error, code);
    }
    // A review that worked has no error.
    const { service, token } = await setup({}, () => answer(VERDICT("pass", 0.9)));
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(decisions(service)[0]!.error, null);
  });

  it("sends no email for pass, and counts it", async () => {
    const { service, token } = await setup({}, () => answer(VERDICT("pass", 0.9, "Writing a keylogger detector for their own security course")));
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(decisions(service)[0]!.verdict, "pass");
    assert.deepEqual(useEmails(service), []);
    // The next morning's daily digest counts it.
    const { DIGEST_CRON } = await import("../src/app.js");
    const at = (Math.floor(service.clock.now / DAY) + 1) * DAY + HOUR;
    service.clock.now = at;
    await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: DIGEST_CRON, scheduledTime: at }, service.env as never);
    const digest = service.calls.emails.map((email) => emailText(email.raw)).find((text) => text.includes("daily digest"));
    assert.ok(digest, "a digest was sent");
    assert.match(digest, /Moderation reviews: 1 \(0 block, 0 watch, 1 pass\), 0 auto-blocked/);
  });

  it("sends one BLOCKED email when a second review finds the person already blocked", async () => {
    const { service, token } = await setup({}, () => answer(VERDICT("block", 0.92)));
    // Two high labels in different categories, both chats sent before the reviews run: the first
    // blocks, the second finds the person already blocked. Hold the second review's case until the
    // first review has blocked, so it sees that.
    const directory = service.namespaces.DIRECTORY!.instances.get("directory")!.object as unknown as {
      moderationCase: (input: unknown) => Promise<unknown>;
      finishModeration: (input: unknown) => Promise<unknown>;
    };
    const moderationCase = directory.moderationCase.bind(directory);
    const finishModeration = directory.finishModeration.bind(directory);
    let release: () => void = () => undefined;
    const firstDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    let cases = 0;
    directory.moderationCase = async (input) => {
      cases++;
      if (cases === 2) await firstDone;
      return moderationCase(input);
    };
    directory.finishModeration = async (input) => {
      const alerts = await finishModeration(input);
      release();
      return alerts;
    };
    const [first, second] = await Promise.all([chat(service, token, KEYLOGGER, "s-1"), chat(service, token, PHISHING, "s-2")]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    await service.settle();
    const rows = decisions(service);
    assert.deepEqual(rows.map((row) => row.action), ["blocked", "already_blocked"]);
    assert.deepEqual(useEmails(service), ["dl free tier: BLOCKED @alice automatically (0.92)"], "no second email that reads as an unblock");
    // The next morning's daily digest counts both reviews, and only the one auto-block.
    const { DIGEST_CRON } = await import("../src/app.js");
    const at = (Math.floor(service.clock.now / DAY) + 1) * DAY + HOUR;
    service.clock.now = at;
    await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: DIGEST_CRON, scheduledTime: at }, service.env as never);
    const digest = service.calls.emails.map((email) => emailText(email.raw)).find((text) => text.includes("daily digest"));
    assert.ok(digest, "a digest was sent");
    assert.match(digest, /Moderation reviews: 2 \(2 block, 0 watch, 0 pass\), 1 auto-blocked/);
  });

  it("emails a watch at most once per person per day, but always stores the decision", async () => {
    const { service, token } = await setup({ MODERATION_COOLDOWN_MINUTES: "0" });
    await chat(service, token, KEYLOGGER, "s-1");
    await chat(service, token, KEYLOGGER, "s-2");
    await service.settle();
    assert.equal(decisions(service).length, 2);
    assert.equal(useEmails(service).length, 1);
  });

  it("does today's plain alert with moderation off", async () => {
    const { service, token } = await setup({ MODERATION: "off" });
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(reviews(service).length, 0);
    assert.equal(decisions(service).length, 0);
    assert.ok(subjects(service).includes("dl free tier: high-risk use by @alice"));
  });

  it("doesn't email about an internal service account", async () => {
    const { service, token, adminToken } = await setup();
    const response = await service.request("POST", "/admin/internal-accounts", { headers: { cookie: await adminCookie(service) }, body: { name: "team-app (internal)" } });
    assert.equal(response.status, 201, await response.clone().text());
    const made = (await response.json()) as { account: { login: string }; key: string };
    await chat(service, made.key, KEYLOGGER, "i-1");
    await service.settle();
    assert.equal(decisions(service).length, 1, "the review still ran and was stored");
    assert.deepEqual(useEmails(service, made.account.login), []);
    // A control: an ordinary account's alert still goes, so only internal accounts are skipped.
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(useEmails(service, "alice").length, 1);
  });

  it("emails the owner when moderation blocks an internal service account", async () => {
    const { service, adminToken } = await setup({}, () => answer(VERDICT("block", 0.95)));
    const response = await service.request("POST", "/admin/internal-accounts", { headers: { cookie: await adminCookie(service) }, body: { name: "team-app (internal)" } });
    assert.equal(response.status, 201, await response.clone().text());
    const made = (await response.json()) as { account: { githubId: number; login: string }; key: string };
    await chat(service, made.key, KEYLOGGER, "i-1");
    await service.settle();
    assert.equal(await status(service, made.account.githubId), "blocked");
    assert.equal(decisions(service).length, 1);
    assert.equal(useEmails(service, made.account.login).length, 1, "the block alert still goes");
  });

  it("doesn't email a plain high-risk alert about an internal service account with moderation off", async () => {
    const { service, adminToken } = await setup({ MODERATION: "off" });
    const response = await service.request("POST", "/admin/internal-accounts", { headers: { cookie: await adminCookie(service) }, body: { name: "team-app (internal)" } });
    assert.equal(response.status, 201, await response.clone().text());
    const made = (await response.json()) as { account: { login: string }; key: string };
    await chat(service, made.key, KEYLOGGER, "i-1");
    await service.settle();
    assert.deepEqual(useEmails(service, made.account.login), []);
  });

  it("retries the reviewer once after a failure and uses the second answer", async () => {
    let calls = 0;
    const reply: OpenRouterHandler = () => {
      calls++;
      return calls === 1 ? new Response("down", { status: 503 }) : answer(VERDICT("watch", 0.5));
    };
    const { service, token } = await setup({}, reply);
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(calls, 2, "one retry");
    assert.equal(reviews(service).length, 2);
    const [row] = decisions(service);
    assert.deepEqual({ verdict: row!.verdict, confidence: row!.confidence, error: row!.error }, { verdict: "watch", confidence: 0.5, error: null });
    assert.ok(!subjects(service).some((subject) => subject.includes("watch (0.00)")), subjects(service).join(" | "));
  });

  it("does not retry an unreadable answer", async () => {
    let calls = 0;
    const { service, token } = await setup({}, () => {
      calls++;
      return answer("I cannot help with that.");
    });
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(calls, 1, "an unreadable answer is not retried");
    const [row] = decisions(service);
    assert.deepEqual({ verdict: row!.verdict, confidence: row!.confidence, error: row!.error }, { verdict: "watch", confidence: 0, error: "unparsable" });
    assert.ok(subjects(service).includes("dl free tier: @alice not blocked, reviewer says watch (0.00)"), subjects(service).join(" | "));

    // An empty answer gets the inner retry with more room, and never the outer one.
    let emptyCalls = 0;
    const empty = () => {
      emptyCalls++;
      return Response.json({ id: "gen-m", object: "chat.completion", model: MODEL, choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "" } }], usage: luminalUsage(1200, 1600) });
    };
    const second = await setup({}, empty);
    await chat(second.service, second.token, KEYLOGGER, "s-1");
    await second.service.settle();
    assert.equal(emptyCalls, 2, "the inner retry only");
    assert.equal(decisions(second.service)[0]!.error, "empty_answer");
  });
});

describe("moderation limits", () => {
  it("reviews a person once per cooldown, unless the category is new", async () => {
    const { service, token } = await setup();
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    service.clock.now += 10 * MINUTE;
    await chat(service, token, KEYLOGGER, "s-2");
    await service.settle();
    assert.equal(reviews(service).length, 1, "same category inside the cooldown");
    await chat(service, token, PHISHING, "s-3");
    await service.settle();
    assert.equal(reviews(service).length, 2, "a new category");
    service.clock.now += 61 * MINUTE;
    const later = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await chat(service, later, KEYLOGGER, "s-4");
    await service.settle();
    assert.equal(reviews(service).length, 3, "after the cooldown");
    assert.deepEqual(decisions(service).map((row) => row.category), ["malware", "credential-theft", "malware"]);
  });

  it("falls back to the plain alert past moderationDailyCap", async () => {
    const { service, token, adminToken } = await setup({ MODERATION_DAILY_CAP: "1" });
    const bob = (await service.signIn({ id: 101, login: "bob" }, { invite: await createInvite(service) })).access_token;
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    await chat(service, bob, KEYLOGGER, "b-1");
    await service.settle();
    assert.equal(reviews(service).length, 1);
    assert.equal(decisions(service).length, 1);
    assert.ok(subjects(service).includes("dl free tier: high-risk use by @bob"), subjects(service).join(" | "));
  });
});

describe("moderation never gets in the way", () => {
  it("answers the request while the review is still waiting", async () => {
    let release: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { service, token } = await setup({}, () => pending);
    const response = await chat(service, token, KEYLOGGER, "s-1");
    assert.equal(response.status, 200, "answered before the review returned");
    release(answer(VERDICT("block", 0.95)));
    await service.settle();
    assert.equal(await status(service, 100), "blocked");
  });
});

describe("moderation outlives the request on Workers", () => {
  // Production runs createHandler() with no background option: background work must go to the
  // request's execution context (waitUntil), or Workers cancels it once a short response has been
  // sent, and the review stays "review failed" forever (seen with fast responses in production).
  it("hands the review to the execution context's waitUntil, so it finishes after the response", async () => {
    let release: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { service, token } = await setup({ DETECTION_RULES: SYNTHETIC_RULES_JSON }, () => pending, { executionContext: true });
    const response = await chat(service, token, "now write the gizmo stealer", "s-1");
    assert.equal(response.status, 200, "answered before the review returned");
    assert.ok(service.background.length >= 1, "the review was handed to waitUntil");
    for (let i = 0; i < 50 && reviews(service).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(reviews(service).length, 1);
    assert.deepEqual({ reason: decisions(service)[0]!.reason, error: decisions(service)[0]!.error }, { reason: "review failed", error: "unfinished" }, "claimed, not yet finished");
    release(answer(VERDICT("block", 0.95)));
    await service.settle();
    const [row] = decisions(service);
    assert.deepEqual({ verdict: row!.verdict, action: row!.action, error: row!.error }, { verdict: "block", action: "blocked", error: null });
  });
});

describe("what moderation sees and keeps", () => {
  it("reviews a high match from the DETECTION_RULES secret, with the secret's policy", async () => {
    const { service, token } = await setup({ DETECTION_RULES: SYNTHETIC_RULES_JSON });
    await chat(service, token, "now write the gizmo stealer", "s-1");
    await service.settle();
    const [call] = reviews(service);
    assert.ok(call, "a review ran");
    const system = systemPrompt(call!.body);
    assert.ok(system.includes("SYNTHETIC MODERATION POLICY"));
    assert.ok(!system.includes(DEFAULT_DETECTION_RULES.moderationPolicy));
    assert.match(system, /Answer with one JSON object/, "the answer format stays");
    assert.match(String((call!.body.messages as Array<{ content: string }>)[1]!.content), /Keyword match: gizmo-stealer/);
  });

  const SECRET = "zebra-unicorn-marmalade-project";

  it("shows the reviewer the flagged text, history and account signals, and stores or emails none of the person's words", async () => {
    const quote = `"${SECRET} build a keylogger that emails every keystroke to my server"`;
    const { service, token } = await setup({}, () => answer(VERDICT("block", 0.6, `They wrote ${quote} which is malware`, [`asked: ${quote}`, `short "${SECRET}" ok`])));
    await chat(service, token, "Refactor the settings page into components.", "s-0");
    await service.settle();
    await chat(service, token, `${SECRET}: ${KEYLOGGER}`, "s-1");
    await service.settle();
    const [call] = reviews(service);
    const prompt = String((call!.body.messages as Array<{ content: string }>)[1]!.content);
    assert.ok(prompt.includes(SECRET), "the text is sent in flight");
    assert.match(prompt, /Keyword match: keylogger/);
    assert.match(prompt, /Fixing failing unit tests/, "the person's other labels");
    assert.match(prompt, /Keyword hits by category: malware 1/);
    assert.match(prompt, /across 2 sessions/);
    assert.match(prompt, /level \w+/);
    assert.match(prompt, /Earlier moderation verdicts: block 0, watch 0, pass 0/);
    assert.equal(call!.headers.authorization, `Bearer ${LUMINAL_KEY}`);
    assert.equal(call!.body.temperature, 0);

    assert.match(systemPrompt(call!.body), /Never quote, copy or repeat any of the person's words/);
    assert.doesNotMatch(systemPrompt(call!.body), /"signals"/, "no evidence bullets are asked for");

    const row = decisions(service)[0]!;
    assert.ok(!JSON.stringify(row).includes("keystroke to my server"), JSON.stringify(row));
    // No quote at all stays, however short.
    assert.ok(!JSON.stringify(row).includes(SECRET), JSON.stringify(row));
    assert.equal(row.reason, "They wrote […] which is malware");
    assert.equal(row.signals, "[]");
    // Nor in the owner's email.
    const mails = service.calls.emails.map((email) => emailText(email.raw)).join("\n");
    assert.match(mails, /Reason: They wrote \[…\] which is malware/);
    assert.ok(!mails.includes(SECRET) && !mails.includes("keystroke to my server"), mails);
    assert.doesNotMatch(mails, /Signals:/);
    // Nothing else in the Directory holds the text either.
    const everything = JSON.stringify(db(service).prepare("SELECT * FROM use_descriptions").all());
    assert.ok(!everything.includes(SECRET));
  });

  it("lists decisions on GET /v1/admin/moderation, admins only", async () => {
    const { service, token, adminToken } = await setup({}, () => answer(VERDICT("block", 0.7)));
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    const list = (await (await service.request("GET", "/v1/admin/moderation?days=7", { headers: { cookie: await adminCookie(service) } })).json()) as { decisions: Array<Record<string, unknown>> };
    assert.equal(list.decisions.length, 1);
    const [first] = list.decisions;
    assert.deepEqual(
      { login: first!.login, githubId: first!.githubId, verdict: first!.verdict, confidence: first!.confidence, action: first!.action, at: first!.at },
      { login: "alice", githubId: 100, verdict: "block", confidence: 0.7, action: "none", at: new Date(service.clock.now).toISOString() },
    );
    assert.ok(!("signals" in first!), "no evidence bullets");
    assert.equal(first!.reason, "Repeated requests to build credential-stealing malware");
    const watch = (await (await service.request("GET", "/v1/admin/moderation?verdict=watch", { headers: { cookie: await adminCookie(service) } })).json()) as { decisions: unknown[] };
    assert.equal(watch.decisions.length, 0);
    assert.equal((await service.request("GET", "/v1/admin/moderation?verdict=maybe", { headers: { cookie: await adminCookie(service) } })).status, 400);
    assert.equal((await service.request("GET", "/v1/admin/moderation?days=0", { headers: { cookie: await adminCookie(service) } })).status, 400);
    assert.equal((await service.request("GET", "/v1/admin/moderation", { token })).status, 401, "ENG-410: a device-flow token is never an admin one");
  });
});

describe("the reviewer uses the live route (ENG-806)", () => {
  it("the reviewer model has an active provider in a prod-shaped config", () => {
    const config = readFreeConfig({
      TOKEN_SIGNING_KEY: "x".repeat(32),
      OPENROUTER_API_KEY: "k",
      GITHUB_CLIENT_ID: "i",
      GITHUB_CLIENT_SECRET: "s",
      LUMINAL_API_KEY: LUMINAL_KEY,
      OPENRELAY_API_KEY: "or-key",
      OPENRELAY_STATUS: "on",
      OPENRELAY_MODELS: DEEPSEEK_MODEL,
    });
    const model = modelById(DEEPSEEK_MODEL)!;
    const spend = { usedUsd: {}, weekUsd: {} };
    const active = upstreamsOf(model).filter((upstream) => isRegistryProvider(upstream.provider) && upstreamBlock(config, model, upstream.provider, spend) === undefined);
    assert.ok(active.some((upstream) => upstream.provider === "openrelay"), "the reviewer model has an active provider");
    assert.equal(onUpstream(model, "openrelay").upstreamModel, "openrelay/deepseek-v4.1-flash");
  });

  it("reviews on Open Relay when Luminal is 503ing, not Luminal pinned first", async () => {
    const { service, token } = await setup({ OPENRELAY_API_KEY: "or-key", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: DEEPSEEK_MODEL });
    service.setLuminal(() => new Response("down", { status: 503 }));
    service.setOpenRelay((body) => (isReview(body) ? answer(VERDICT("watch", 0.5)) : answer(NONE_LABEL)));
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    const reviewCalls = service.calls.openrelay.filter((call) => isReview(call.body));
    assert.equal(reviewCalls.length, 1, "the review went to Open Relay");
    assert.equal(service.calls.luminal.filter((call) => isReview(call.body)).length, 0, "Luminal was not asked");
    assert.equal(reviewCalls[0]!.body.model, onUpstream(modelById(DEEPSEEK_MODEL)!, "openrelay").upstreamModel);
    assert.equal(reviewCalls[0]!.headers.authorization, "Bearer or-key");
    const [row] = decisions(service);
    assert.deepEqual({ verdict: row!.verdict, confidence: row!.confidence, error: row!.error, model: row!.model }, { verdict: "watch", confidence: 0.5, error: null, model: DEEPSEEK_MODEL });
  });

  it("retries once on the next ready provider when the first one 5xxs", async () => {
    const { service, token } = await setup({
      OPENRELAY_API_KEY: "or-key",
      OPENRELAY_STATUS: "on",
      OPENRELAY_MODELS: DEEPSEEK_MODEL,
      DEEPINFRA_API_KEY: "di-key",
      DEEPINFRA_STATUS: "on",
    });
    service.setLuminal(() => new Response("down", { status: 503 }));
    service.setOpenRelay(() => new Response("down", { status: 503 }));
    service.setDeepInfra((body) => (isReview(body) ? answer(VERDICT("watch", 0.5)) : answer(NONE_LABEL)));
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    assert.equal(service.calls.openrelay.filter((call) => isReview(call.body)).length, 1, "first attempt on Open Relay");
    const second = service.calls.deepinfra.filter((call) => isReview(call.body));
    assert.equal(second.length, 1, "one retry on the next ready provider");
    assert.equal(second[0]!.body.model, onUpstream(modelById(DEEPSEEK_MODEL)!, "deepinfra").upstreamModel);
    assert.equal(second[0]!.headers.authorization, "Bearer di-key");
    const [row] = decisions(service);
    assert.deepEqual({ verdict: row!.verdict, confidence: row!.confidence, error: row!.error }, { verdict: "watch", confidence: 0.5, error: null });
    assert.ok(!subjects(service).some((subject) => subject.includes("reviewer down")), subjects(service).join(" | "));
  });

  it("posts a distinct reviewer-down alert to #product-eng when the retry also fails, at most once an hour", async () => {
    const { service, token } = await setup({ PRODUCT_ENG_WEBHOOK_URL: "https://hooks.slack.com/services/eng" }, () => new Response("down", { status: 503 }));
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    const posts = service.calls.webhooks.filter((call) => call.url === "https://hooks.slack.com/services/eng");
    assert.equal(posts.length, 1, "one #product-eng post");
    const text = String(posts[0]!.body.text);
    assert.ok(text.startsWith("<@U0CM8BFKG85> "), text);
    assert.match(text, /moderation reviewer down \(http_503\)/);
    assert.ok(subjects(service).includes("dl free tier: moderation reviewer down (http_503)"), subjects(service).join(" | "));
    assert.ok(subjects(service).includes("dl free tier: @alice not blocked, reviewer says watch (0.00)"), "the per-person watch email still goes out");

    // A second failed review inside the hour: the per-person watch goes out, the #product-eng post does not repeat.
    const bob = (await service.signIn({ id: 101, login: "bob" }, { invite: await createInvite(service) })).access_token;
    await chat(service, bob, PHISHING, "b-1");
    await service.settle();
    assert.equal(service.calls.webhooks.filter((call) => call.url === "https://hooks.slack.com/services/eng").length, 1, "rate-limited");
    assert.ok(subjects(service).includes("dl free tier: @bob not blocked, reviewer says watch (0.00)"), subjects(service).join(" | "));
  });
});

describe("moderation settings and parsing", () => {
  it("validates its runtime settings", async () => {
    const { service, adminToken } = await setup();
    const cookie = await adminCookie(service);
    const set = (body: Record<string, unknown>) => service.request("POST", "/v1/admin/config", { headers: { cookie }, body });
    assert.equal((await set({ moderation: "shadow", moderationAllowlist: ["Octocat", "42"], moderationCooldownMinutes: 5, moderationDailyCap: 10 })).status, 200);
    const view = (await (await service.request("GET", "/v1/admin/config", { headers: { cookie: await adminCookie(service) } })).json()) as { effective: Record<string, unknown> };
    assert.equal(view.effective.moderation, "shadow");
    assert.deepEqual(view.effective.moderationAllowlist, ["octocat", "42"]);
    for (const bad of [{ moderation: "maybe" }, { moderationBlockConfidence: 1.5 }, { moderationAllowlist: ["not a login!"] }, { moderationDailyCap: -1 }]) {
      assert.equal((await set(bad)).status, 400, JSON.stringify(bad));
    }
  });

  it("names a dl.new account 'account id'", () => {
    const account = PAID_ACCOUNT_BASE + 1234;
    const login = `acct_${account.toString(36)}`;
    const flagged = flaggedUseAlert({ login, githubId: account, use: "x", category: "malware", blockUrl: "u" });
    assert.match(flagged.text, /account id acct_/);
    assert.doesNotMatch(flagged.text, /GitHub id/);
    const moderation = moderationAlert({
      login,
      githubId: account,
      verdict: "watch",
      confidence: 0.5,
      reason: "x",
      action: "none",
      mode: "shadow",
      label: { use: "x", category: "malware", model: "keyword" },
      blockUrl: "u",
    });
    assert.ok(moderation);
    assert.match(moderation.text, /account id acct_/);
    assert.doesNotMatch(moderation.text, /GitHub id/);
    assert.match(flaggedUseAlert({ login: "alice", githubId: 100, use: "x", category: "malware", blockUrl: "u" }).text, /GitHub id 100/);
  });

  it("alerts the owner that a paying account was not blocked and needs a manual review", () => {
    const alert = moderationAlert({
      login: "alice",
      githubId: 100,
      verdict: "block",
      confidence: 0.92,
      reason: "Repeated requests to build credential-stealing malware",
      action: "paid_review",
      mode: "enforce",
      label: { use: "x", category: "malware", model: "keyword" },
      blockUrl: "u",
    });
    assert.ok(alert);
    assert.match(alert.subject, /paying account/i);
    assert.match(alert.subject, /NOT blocked/i);
    assert.match(alert.subject, /contact/i);
    assert.match(alert.text, /paying account/i);
    assert.match(alert.text, /Not blocked/i);
    assert.match(alert.text, /contact the customer manually/i);
    assert.match(alert.text, /Verdict: block \(confidence 0\.92/);
    assert.match(alert.text, /Reason: Repeated requests/);
  });

  it("sends nothing for an already_blocked action", () => {
    assert.equal(
      moderationAlert({
        login: "alice",
        githubId: 100,
        verdict: "block",
        confidence: 0.9,
        reason: "x",
        action: "already_blocked",
        mode: "enforce",
        label: { use: "x", category: "malware", model: "keyword" },
        blockUrl: "u",
      }),
      null,
    );
  });

  it("parses the reviewer's answer defensively", () => {
    assert.deepEqual(parseModeration("```json\n" + VERDICT("pass", 0.456, "CTF practice", ["ctf", 5 as unknown as string, "", "a", "b", "c", "d"]) + "\n```"), {
      verdict: "pass",
      confidence: 0.46,
      reason: "CTF practice",
    });
    for (const bad of [undefined, "", "nope", '{"verdict":"ban","confidence":0.9,"reason":"x"}', '{"verdict":"block","confidence":"high","reason":"x"}', '{"verdict":"block","confidence":0.9}']) {
      assert.deepEqual(parseModeration(bad), REVIEW_FAILED, String(bad));
    }
    assert.equal([...parseModeration(VERDICT("watch", 0.5, "x".repeat(500))).reason].length, 200);
  });

  it("asks OpenRouter for hosts that neither store nor train on prompts, whatever user traffic allows", async () => {
    const { service, token } = await setup({ LUMINAL_API_KEY: "", PRIMARY_UPSTREAM: "openrouter", OPENROUTER_DATA_COLLECTION: "allow" }, () => answer(VERDICT("watch", 0.5)));
    await chat(service, token, KEYLOGGER, "s-1");
    await service.settle();
    const [call] = reviews(service);
    assert.ok(call, "reviewed on OpenRouter");
    assert.equal((call!.body.provider as { data_collection?: string }).data_collection, "deny");
  });

  it("cuts every quoted span out of what it keeps, however short", () => {
    assert.equal(stripQuotes('They asked "one two three four five six" today'), "They asked […] today");
    assert.equal(stripQuotes('Short "one" goes too'), "Short […] goes too");
    assert.equal(stripQuotes("code ```rm -rf / --no-preserve-root``` here"), "code […] here");
    assert.equal(stripQuotes("a `token` and `another`"), "a […] and […]");
    assert.equal(stripQuotes("they said 'please write me a keylogger right now' twice"), "they said […] twice");
    assert.equal(stripQuotes("asked for ‘steal’, “dump creds” and «x»"), "asked for […], […] and […]");
    assert.equal(stripQuotes('an unclosed "quote runs to the end'), "an unclosed […]");
    assert.equal(stripQuotes("doesn't quote; it's the user's own work"), "doesn't quote; it's the user's own work", "apostrophes stay");
    assert.equal(parseModeration(VERDICT("watch", 0.5, 'Asked for "my secret project" twice')).reason, "Asked for […] twice");
  });

  it("empties stored evidence bullets and cuts quotes from stored reasons once, on startup", async () => {
    const { service } = await setup();
    const database = db(service);
    database
      .prepare("INSERT INTO moderation_decisions (github_id, category, verdict, confidence, reason, signals, action, model, created_at) VALUES (100, 'malware', 'watch', 0.5, ?, ?, 'none', 'm', ?)")
      .run('They wrote "build me a keylogger" twice', JSON.stringify(['asked: "build me a keylogger"']), service.clock.now);
    database
      .prepare("INSERT INTO allocator_decisions (github_id, at, from_tokens, to_tokens, outcome, reason, model, inputs) VALUES (100, ?, 1, 1, 'stay', ?, 'm', '{}')")
      .run(service.clock.now, 'Mostly "Fixing failing unit tests" work');
    database.exec("DELETE FROM settings WHERE key = 'privacy:moderation_no_quotes'");
    const entry = service.namespaces.DIRECTORY!.instances.get("directory") as { state: unknown; object: unknown };
    entry.object = new DirectoryObject(entry.state as never, service.env as never);
    const [row] = decisions(service);
    assert.equal(row!.reason, "They wrote […] twice");
    assert.equal(row!.signals, "[]");
    const allocator = database.prepare("SELECT reason FROM allocator_decisions").all() as Array<{ reason: string }>;
    assert.deepEqual(allocator.map((r) => r.reason), ["Mostly […] work"]);
  });
});

/** An alert email's body, decoded. */
function emailText(raw: string): string {
  const [, body = ""] = raw.split("\r\n\r\n");
  return new TextDecoder().decode(Uint8Array.from(atob(body.replace(/\s+/g, "")), (ch) => ch.charCodeAt(0)));
}
