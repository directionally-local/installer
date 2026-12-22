import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service, openRelayCompletion, openRelayUsage } from "./harness.js";
import { renderUserEmail, USER_EMAILS } from "../src/user-emails.js";
import { packWeekLimitMessage } from "../src/topup-pack.js";

/**
 * ENG-366, the cap-hit pack line: a paid plan's 402 carries the DeepSeek top-up pack's offer
 * ("$20 of DeepSeek, 1B tokens (95.5% caching applied), good until 8 Mar: https://dl.new/usage?buy=ds-1b"),
 * its details carry `topup`, and the account gets the plan_cap email once a week. Only a paid
 * plan, only with billing on and a pack on sale, and only for a refusal a DeepSeek pack can fix:
 * a Kimi cap with DeepSeek room, or no packs on sale, leaves the 402 as it was.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const DAY = 86_400_000;
const KEYS = { OPENAI_API_KEY: "test-openai", LUMINAL_API_KEY: "test-luminal", FIREWORKS_API_KEY: "test-fireworks" };
const BASE = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" };
const BILLING = { STRIPE_SECRET_KEY: "sk_test_pack", STRIPE_WEBHOOK_SECRET: "whsec_test_pack_0123456789" };

let ips = 0;
const ip = () => `10.41.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

/** A service with the fake USER_EMAIL binding on, so plan_cap's send is recorded in calls.userEmail. */
async function world(vars: Record<string, string> = {}) {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...KEYS, ...BILLING, ...vars }, { userEmail: true });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

/** Makes account `githubId` a paying subscriber on `tier`. */
async function subscribe(service: Service, tier: "starter" | "plus" | "max" | "fast20", githubId = 100): Promise<void> {
  await service.account(githubId).applySubscription({ subscriptionId: `sub_${githubId}`, state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(githubId).setPlanTier(tier), true);
}

const chat = (service: Service, token: string, model: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } });

/** A usage object that spends a plan's tiny test meter in one request. */
const big = () => completion(luminalUsage(2000, 10));

/** The plan_cap emails the account got (the welcome and plan_80 ones are not it). */
const capEmails = (service: Service) => service.calls.userEmail.filter((message) => message.subject === "your dl tokens for this week are used up");

/** The pack line's "good until" date, as packOfferLine writes it: "2 Feb". */
function untilText(now: number, days = 90): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const until = new Date(now + days * DAY);
  return `${until.getUTCDate()} ${months[until.getUTCMonth()]}`;
}

/** Spends the plan's DeepSeek week, then returns the next request's 402 body. */
async function capped(service: Service, token: string, model = MODEL): Promise<Record<string, any>> {
  service.setLuminal(() => big());
  assert.equal((await chat(service, token, model)).status, 200);
  await service.settle();
  const refused = await chat(service, token, model);
  assert.equal(refused.status, 402, await refused.clone().text());
  await service.settle();
  return (await refused.json()) as Record<string, any>;
}

describe("the cap-hit pack line: a paid plan's 402", () => {
  it("a Plus subscriber at the DeepSeek cap gets the pack line, details.topup, and one plan_cap email", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_DEEPSEEK: "1000" });
    await subscribe(service, "plus");
    const error = (await capped(service, token)).error;
    assert.equal(error.code, "plan_limit");
    assert.ok(
      String(error.message).endsWith(`Need more now? $20 of DeepSeek, 1B tokens (95.5% caching applied), good until ${untilText(service.clock.now)}: https://dl.new/usage?buy=ds-1b`),
      String(error.message),
    );
    assert.equal(error.topup.pack, "ds-1b");
    assert.equal(error.topup.usd, 20);
    assert.equal(error.topup.realTokens, 1_000_000_000);
    assert.equal(error.topup.url, "https://dl.new/usage?buy=ds-1b");
    assert.equal(error.topup.goodUntil, new Date(service.clock.now + 90 * DAY).toISOString());
    const emails = capEmails(service);
    assert.equal(emails.length, 1, "one plan_cap email");
    const text = String(emails[0]!.text);
    assert.match(text, /https:\/\/dl\.new\/usage\?buy=ds-1b/);
    assert.match(text, /you've used all ~\S+ DeepSeek V4\.1 Flash 1214 tokens on your Plus plan \(95\.5% caching applied\)\./);
    assert.match(text, /1\. add 1B DeepSeek tokens for \$20: https:\/\/dl\.new\/usage\?buy=ds-1b/);
  });

  it("a cost-guard refusal names the real-token cap, carries the pack line and sends the plan_cap email (ENG-512)", async () => {
    const { service, token } = await world({ PLAN_COST_GUARD: "enforce", PLAN_COST_PLUS: "1000" });
    await subscribe(service, "plus");
    service.setLuminal(() => big());
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    const refused = await chat(service, token, MODEL);
    assert.equal(refused.status, 402, await refused.clone().text());
    await service.settle();
    const error = ((await refused.json()) as Record<string, any>).error;
    assert.equal(error.reason, "cost");
    assert.equal(error.realLimit, 1000);
    assert.ok(
      String(error.message).endsWith(`Need more now? $20 of DeepSeek, 1B tokens (95.5% caching applied), good until ${untilText(service.clock.now)}: https://dl.new/usage?buy=ds-1b`),
      String(error.message),
    );
    // ENG-993: the refusal names real tokens, the week's real count and cache share, and the ceiling guide.
    assert.match(String(error.message), /^You've used this week's ~1K real DeepSeek tokens on Plus \(2\.01K real tokens this week, 0% cached\)\. Resets Mon 00:00 UTC \(in [^)]+\)\. Weekly real-token ceiling: https:\/\/dl\.new\/caching#ceiling Need more now\? /);
    assert.equal(error.topup.pack, "ds-1b");
    const emails = capEmails(service);
    assert.equal(emails.length, 1, "one plan_cap email");
    assert.match(String(emails[0]!.text), /you've used this week's ~1K DeepSeek tokens on your Plus plan \(95\.5% caching applied\)\./);
    assert.match(String(emails[0]!.text), /1\. add 1B DeepSeek tokens for \$20: https:\/\/dl\.new\/usage\?buy=ds-1b/);
  });

  it("a second capped request still carries the line but sends no second email (once a week)", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_DEEPSEEK: "1000" });
    await subscribe(service, "plus");
    await capped(service, token);
    assert.equal(capEmails(service).length, 1);
    const again = await chat(service, token, MODEL);
    assert.equal(again.status, 402);
    await service.settle();
    const error = ((await again.json()) as Record<string, any>).error;
    assert.match(String(error.message), /Need more now\? \$20 of DeepSeek, 1B tokens \(95\.5% caching applied\), good until /);
    assert.equal(capEmails(service).length, 1, "once per week");
  });

  it("a Kimi-only cap with DeepSeek room gets no pack line and no plan_cap email", async () => {
    const { service, token } = await world({ OPENRELAY_API_KEY: "test-openrelay", OPENRELAY_STATUS: "on", PLAN_TOKENS_PLUS_KIMI: "1000" });
    await subscribe(service, "plus");
    // No fallback: a Kimi cap is a refusal, not a DeepSeek request in its place.
    await service.account(100).setPlanFallback(false);
    service.setOpenRelay(() => openRelayCompletion(openRelayUsage(2000, 10)));
    assert.equal((await chat(service, token, KIMI)).status, 200);
    await service.settle();
    const refused = await chat(service, token, KIMI);
    assert.equal(refused.status, 402, await refused.clone().text());
    await service.settle();
    const error = ((await refused.json()) as Record<string, any>).error;
    assert.equal(error.code, "plan_limit");
    assert.doesNotMatch(String(error.message), /Need more now\?/);
    assert.equal(error.topup, undefined);
    assert.equal(capEmails(service).length, 0);
  });

  it("with no packs on sale the 402 is unchanged: no line, no email", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_DEEPSEEK: "1000", TOPUP_PACKS: "[]" });
    await subscribe(service, "plus");
    const error = (await capped(service, token)).error;
    assert.equal(error.code, "plan_limit");
    assert.doesNotMatch(String(error.message), /Need more now\?/);
    assert.equal(error.topup, undefined);
    assert.equal(capEmails(service).length, 0);
  });

  it("an account that already bought this week's pack gets when the next opens, not the offer, and no email", async () => {
    const { service, token } = await world({ PLAN_TOKENS_PLUS_DEEPSEEK: "1000" });
    await subscribe(service, "plus");
    // A pack bought this week with nothing left: the week's pack is used, so there is no offer.
    await service.account(100).buyPack({ sessionId: "cs_used", tokens: 0, createdAt: service.clock.now, expiresAt: service.clock.now + 90 * DAY });
    const error = (await capped(service, token)).error;
    assert.equal(error.code, "plan_limit");
    assert.ok(String(error.message).endsWith(packWeekLimitMessage(service.clock.now)), String(error.message));
    assert.match(String(error.message), /You've used this week's pack\. Your next pack opens Mon 9 Nov 00:00 UTC\.$/);
    assert.doesNotMatch(String(error.message), /Need more now\?/);
    // Nothing to buy until the week turns, so no details.topup and no usage?buy link (ENG-471).
    assert.equal(error.topup, undefined);
    assert.equal(capEmails(service).length, 0, "no plan_cap email when this week's pack is used");
  });

  it("a Fast plan's line says standard speed, not ultra-fast", async () => {
    const { service, token } = await world({ PLAN_TOKENS_FAST20_DEEPSEEK: "1000" });
    await subscribe(service, "fast20");
    service.setFireworks(() => completion(luminalUsage(2000, 10)));
    assert.equal((await chat(service, token, MODEL)).status, 200);
    await service.settle();
    const refused = await chat(service, token, MODEL);
    assert.equal(refused.status, 402, await refused.clone().text());
    await service.settle();
    const error = ((await refused.json()) as Record<string, any>).error;
    assert.match(String(error.message), /Need more now\? \$20 of DeepSeek, 1B tokens \(95\.5% caching applied\), good until \d{1,2} [A-Z][a-z]{2}, standard speed, not ultra-fast: https:\/\/dl\.new\/usage\?buy=ds-1b$/);
    assert.equal(capEmails(service).length, 1);
  });
});

describe("the cap-hit pack line: the plan_cap email copy", () => {
  it("is lowercase, plain text, with no em or en dash", () => {
    const copy = USER_EMAILS.plan_cap;
    assert.equal(copy.subject, "your dl tokens for this week are used up");
    for (const text of [copy.subject, copy.body]) {
      // Placeholder names are not words: {checkoutUrl} is camelCase by its values interface.
      const words = text.replace(/\{\w+\}/g, "");
      assert.equal(words, words.toLowerCase());
      assert.doesNotMatch(text, /[—–`]/);
    }
    assert.match(copy.body, /^hey,\n/);
  });

  it("fills the used sentence, the pack and the upgrade line", () => {
    const rendered = renderUserEmail("plan_cap", {
      resets: "monday 9 nov",
      unsubscribeUrl: "https://free.directionallylocal.com/email/stop?u=1&t=x",
      planCap: {
        used: "you've used all ~300M DeepSeek V4.1 Flash 1214 tokens on your Plus plan",
        pack: "1B DeepSeek tokens for $20",
        checkoutUrl: "https://dl.new/usage?buy=ds-1b",
        upgrade: "\n2. or move up a plan: https://dl.new/billing",
      },
    });
    assert.match(rendered.body, /you've used all ~300M DeepSeek V4\.1 Flash 1214 tokens on your Plus plan \(95\.5% caching applied\)\./);
    assert.match(rendered.body, /they come back monday 9 nov 00:00 utc\./);
    assert.match(rendered.body, /1\. add 1B DeepSeek tokens for \$20: https:\/\/dl\.new\/usage\?buy=ds-1b\n2\. or move up a plan: https:\/\/dl\.new\/billing/);
    assert.doesNotMatch(rendered.body, /\{\w+\}/);
  });

  it("fills the budget sentence when the week's budget ran out", () => {
    const rendered = renderUserEmail("plan_cap", {
      resets: "monday 9 nov",
      unsubscribeUrl: "https://free.directionallylocal.com/email/stop?u=1&t=x",
      planCap: {
        used: "you've used this week's budget on your Plus plan",
        pack: "1B DeepSeek tokens for $20",
        checkoutUrl: "https://dl.new/usage?buy=ds-1b",
        upgrade: "",
      },
    });
    assert.match(rendered.body, /you've used this week's budget on your Plus plan \(95\.5% caching applied\)\./);
    assert.match(rendered.body, /1\. add 1B DeepSeek tokens for \$20: https:\/\/dl\.new\/usage\?buy=ds-1b\n\nreply here/);
    assert.doesNotMatch(rendered.body, /\{\w+\}/);
  });
});
