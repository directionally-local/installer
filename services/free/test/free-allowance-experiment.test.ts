import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS } from "./paid-fixtures.js";
import { readFreeConfig } from "../src/config.js";
import { freePlanCountedLimit, freePlanCountedLimitForArm, freePlanEmailValues, freePlanLimitMessage, freePlanRealTokens, freePlanView, freePlanWarning, FREE_PLAN_DEFAULTS, type FreeAllowanceArm } from "../src/free-plan.js";
// directory-object.js loads cloudflare:workers, which the harness (imported above) resolves: load it after the harness.
import { parseAccountId } from "../src/accounts.js";
const { armOfAccountNumber } = await import("../src/directory-object.js");

/**
 * ENG-1146: the Free allowance experiment (5M vs 10M a week for new Free sign-ups). The arm is a
 * 50/50 hash of the new account number (half = 5M, full = 10M), stored on the free_plans row at
 * admission and recorded once as the free_arm_assigned funnel event; the cap, the 80% notice,
 * the 402 and its emails, /usage and /v1/me all use the account's arm. Existing Free accounts
 * (no arm) keep the configured 10M.
 */

const NOW = Date.UTC(2026, 10, 26, 9); // a Thursday
const KEYS = { OPENAI_API_KEY: "sk-openai-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
// luminalUsage(4000, 10, 3800) counts 200 x 1 + 3800 x 0.02 + 10 = 286 counted, 4010 real.
const fullConfig = readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" });
const weighted = { ...fullConfig, cachedTokenWeight: 0.02 };

async function webCryptoArm(account: number): Promise<FreeAllowanceArm> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`free-5m:${account}`));
  return (new Uint8Array(digest)[0] ?? 0) % 2 === 0 ? "half" : "full";
}

function emailsTo(service: Service, to: string): Array<{ subject: string; text: string }> {
  return service.calls.userEmail.filter((entry) => entry.to === to).map((entry) => ({ subject: String(entry.subject), text: String(entry.text) }));
}

async function world(vars: Record<string, string> = {}) {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", FREE_PLAN: "on", ...vars }, { userEmail: true, email: true });
  service.clock.now = NOW;
  service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
  return service;
}

function directoryDb(service: Service) {
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: import("node:sqlite").DatabaseSync }).db;
}

const chat = (service: Service, key: string) => service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

async function freeAccount(service: Service, user: { id: number; login: string; email: string }) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as any;
  const made = await service.request("POST", "/web/api-keys", { token: body.token, body: { name: "cc" }, headers: DL });
  assert.equal(made.status, 201, await made.clone().text());
  const key = ((await made.json()) as { key: string }).key;
  const row = directoryDb(service).prepare("SELECT account, arm FROM free_plans WHERE email_norm = ?").get(user.email.toLowerCase()) as { account: number; arm: string | null } | undefined;
  return { body, token: body.token as string, key, account: parseAccountId(body.account.accountId)!, row };
}

describe("ENG-1146: the Free allowance experiment (pure)", () => {
  it("armOfAccountNumber agrees with Web Crypto's sha256 on real account numbers and splits about half and half", async () => {
    for (const account of [1, 2, 7, 8010, 1024, 2 ** 50 + 12345, 2 ** 40 - 1, 0xffffffff, 1234567890123]) {
      assert.equal(armOfAccountNumber(account), await webCryptoArm(account), `account ${account}`);
    }
    let half = 0;
    for (let i = 0; i < 2000; i++) if (armOfAccountNumber(1_000_000 + i * 7919) === "half") half++;
    assert.ok(half > 900 && half < 1100, `half=${half}`);
  });

  it("the arm sets the week: half = the experiment allowance (5M), full and no arm (existing accounts) = the configured one (10M)", () => {
    assert.equal(FREE_PLAN_DEFAULTS.freePlanExperimentRealTokens, 5_000_000);
    assert.equal(FREE_PLAN_DEFAULTS.freePlanWeeklyRealTokens, 10_000_000);
    assert.equal(freePlanRealTokens(weighted, "half"), 5_000_000);
    assert.equal(freePlanRealTokens(weighted, "full"), 10_000_000);
    assert.equal(freePlanRealTokens(weighted, null), 10_000_000);
    assert.equal(freePlanRealTokens(weighted, undefined), 10_000_000);
    assert.equal(freePlanCountedLimitForArm(weighted, "half"), 320_500);
    assert.equal(freePlanCountedLimitForArm(weighted, "full"), 641_000);
    assert.equal(freePlanCountedLimitForArm(weighted, null), 641_000);
    // A half arm never gets more than the configured week (lowering the base lowers both).
    assert.equal(freePlanRealTokens({ freePlanWeeklyRealTokens: 4_000_000 }, "half"), 4_000_000);
    // DeepSeek's counted cap for the full arm is the existing helper's number.
    assert.equal(freePlanCountedLimitForArm(weighted, "full"), freePlanCountedLimit(weighted));
  });

  it("/usage, the 80% notice, the cap-hit message and the free_80/free_100 emails carry the arm's number", () => {
    const half = freePlanView({ on: true, counted: 100_000, config: weighted, now: NOW, arm: "half" });
    assert.equal(half.tokensPerWeek, 5_000_000);
    assert.equal(half.countedLimit, 320_500);
    assert.equal(half.usedAtMix, Math.round((100_000 / 320_500) * 5_000_000));
    assert.equal(half.leftAtMix, 5_000_000 - half.usedAtMix);
    const full = freePlanView({ on: true, counted: 100_000, config: weighted, now: NOW, arm: "full" });
    assert.equal(full.tokensPerWeek, 10_000_000);
    assert.equal(full.countedLimit, 641_000);
    const legacy = freePlanView({ on: true, counted: 100_000, config: weighted, now: NOW });
    assert.equal(legacy.tokensPerWeek, 10_000_000);
    assert.deepEqual(legacy, full, "no arm is the full arm");
    // The 80% line: 270K of 320.5K counted is 84%, and 3.8M used of the ~4.6M real the half week's
    // 320.5K counted cap holds at 95% caching leaves ~845K.
    const warning = freePlanWarning({ counted: 270_000, limit: freePlanCountedLimitForArm(weighted, "half"), realUsed: 3_800_000, cachedShare: 0.95, config: weighted });
    assert.match(warning, /^Free plan: 84% of this week used \(3\.8M of ~4\.6M real tokens, 95% cached\), ~845K left until Mon 00:00 UTC\. At 95% cached the work you sent cost about 1\.1x the tokens it would at the usual 96%\./);
    // The same usage on the full arm's 641K counted cap is 42% (no notice): the arm's own limit decides.
    assert.ok(270_000 < freePlanCountedLimitForArm(weighted, "full") * 0.8);
    const halfValues = freePlanEmailValues({ counted: 330_000, realUsed: 4_100_000, cachedShare: 0.95, config: weighted, arm: "half" });
    assert.equal(halfValues.message, freePlanLimitMessage({ counted: 330_000, limit: 320_500, realLimit: 5_000_000, realUsed: 4_100_000, cachedShare: 0.95, config: weighted }));
    assert.match(halfValues.message, /^Your Free week is used up: 4\.1M real tokens, 95% cached\. Your week resets Mon 00:00 UTC\./);
    assert.equal(halfValues.realUsed, "4.1M");
    // The same usage on the full arm is not a cap hit: the message is the same function, the limit differs.
    const fullValues = freePlanEmailValues({ counted: 330_000, realUsed: 4_100_000, cachedShare: 0.95, config: weighted, arm: "full" });
    assert.equal(fullValues.message, halfValues.message, "the 402 text is the user's own real tokens either way");
    // free_80's tip line (the Starter offer at or above the mix) is the same on both arms.
    assert.equal(freePlanEmailValues({ counted: 260_000, realUsed: 3_200_000, cachedShare: 0.96, config: weighted, arm: "full" }).tip, freePlanEmailValues({ counted: 260_000, realUsed: 3_200_000, cachedShare: 0.96, config: weighted, arm: "half" }).tip);
  });
});

describe("ENG-1146: the Free allowance experiment at sign-in (world)", () => {
  it("splits new Free sign-ups by account number, stores the arm on the row, records free_arm_assigned once, and shows only the half arm 5M", async () => {
    const service = await world();
    const seen = new Set<FreeAllowanceArm>();
    for (let i = 0; i < 14 && seen.size < 2; i++) {
      const email = `arm${i}@example.com`;
      const { token, key, account, row } = await freeAccount(service, { id: 9000 + i, login: `arm${i}`, email });
      assert.ok(row, `free_plans row for ${email}`);
      assert.equal(row!.account, account, "the acct_ id is the account number");
      const arm = row!.arm as FreeAllowanceArm;
      assert.ok(arm === "half" || arm === "full", `arm ${arm}`);
      assert.equal(arm, armOfAccountNumber(account), "the stored arm is the number's hash split");
      assert.equal(arm, await webCryptoArm(account));
      seen.add(arm);
      const events = directoryDb(service).prepare("SELECT id, props FROM funnel_events WHERE event = 'free_arm_assigned' AND account = ?").all(account) as Array<{ id: string; props: string }>;
      assert.equal(events.length, 1, "one free_arm_assigned row per admitted account");
      assert.equal(events[0]!.id, `free_arm:${account}`);
      assert.deepEqual(JSON.parse(events[0]!.props), { arm });
      // /usage and /v1/me?week=1 show the arm's week.
      const usage = (await (await service.request("GET", "/web/usage", { token, headers: DL })).json()) as any;
      assert.equal(usage.freePlan.tokensPerWeek, arm === "half" ? 5_000_000 : 10_000_000);
      assert.equal(usage.freePlan.countedLimit, arm === "half" ? 320_500 : 641_000);
      const me = (await (await service.request("GET", "/v1/me?week=1", { token: key })).json()) as any;
      assert.equal(me.week.tokensPerWeek, arm === "half" ? 5_000_000 : 10_000_000);
      // The welcome email says the arm's number, not the configured 10M.
      await service.settle();
      const welcome = emailsTo(service, email).find((m) => m.subject === "welcome to dl");
      assert.ok(welcome, `welcome for ${email}`);
      assert.match(welcome!.text, new RegExp(`you get ${arm === "half" ? "5M" : "10M"} tokens a week \\(95\\.5% caching applied\\)`));
    }
    assert.deepEqual([...seen].sort(), ["full", "half"], "both arms were admitted in the loop");
    // No public copy change: /web/plans still offers the 10M Free plan with the same line.
    const plans = (await (await service.request("GET", "/web/plans", { headers: DL })).json()) as any;
    assert.equal(plans.freePlan.tokensPerWeek, 10_000_000);
    assert.equal(plans.freePlan.countedTokensPerWeek, 641_000);
    assert.equal(plans.freePlan.line, "Start free (no card) — 10M tokens/week (95.5% caching applied). Sign in with GitHub.");
  });

  it("holds the half arm to its 5M week (80% notice, 402 free_plan_limit and free_100 at the arm's cap), existing accounts and the full arm unchanged", async () => {
    // Scaled world: the configured week is 5,000 real (320 counted) and the experiment arm 2,500
    // real (160 counted), so one 286-counted request crosses 80% of the half arm and the next is refused.
    const service = await world({ FREE_PLAN_WEEKLY_REAL_TOKENS: "5000", FREE_PLAN_EXPERIMENT_REAL_TOKENS: "2500" });
    // An existing Free account (admitted before the experiment: arm NULL) keeps the configured week.
    const legacy = await freeAccount(service, { id: 9500, login: "legacy", email: "legacy@example.com" });
    directoryDb(service).prepare("UPDATE free_plans SET arm = NULL WHERE account = ?").run(legacy.account);
    const legacyUsage = (await (await service.request("GET", "/web/usage", { token: legacy.token, headers: DL })).json()) as any;
    assert.equal(legacyUsage.freePlan.tokensPerWeek, 5_000);
    assert.equal(legacyUsage.freePlan.countedLimit, 321, "the world's cachedTokenWeight: 5,000 real is 321 counted");
    // Existing account: the first request lands at 286 of 321 counted (89%): the 80% notice names
    // the configured 5,000 week, not the experiment's 2,500.
    const legacyFirst = await chat(service, legacy.key);
    assert.equal(legacyFirst.status, 200, await legacyFirst.clone().text());
    assert.match(legacyFirst.headers.get("x-dl-notice") ?? "", /^Free plan: 89% of this week used \(4\.01K of ~/, "existing account's 80% notice uses its full week");
    // 572 of 321 counted: the 402 is refused once the settled meter reads past the cap.
    const legacySecond = await chat(service, legacy.key);
    assert.notEqual(legacySecond.status, 402, "existing account is not refused at the half arm's cap");
    await service.settle();
    const legacyThird = await chat(service, legacy.key);
    assert.equal(legacyThird.status, 402, "existing account is refused at its own cap (the configured week)");
    assert.equal(((await legacyThird.json()) as any).error.code, "free_plan_limit");

    // Find one account in each arm.
    let half: Awaited<ReturnType<typeof freeAccount>> | undefined;
    let full: Awaited<ReturnType<typeof freeAccount>> | undefined;
    for (let i = 0; i < 16 && (half === undefined || full === undefined); i++) {
      const made = await freeAccount(service, { id: 9600 + i, login: `exp${i}`, email: `exp${i}@example.com` });
      if (made.row?.arm === "half" && half === undefined) half = made;
      if (made.row?.arm === "full" && full === undefined) full = made;
    }
    assert.ok(half && full, "found one account in each arm");

    // Half arm: the first request is served (286 counted against 160), the next is refused.
    const first = await chat(service, half!.key);
    assert.equal(first.status, 200, await first.clone().text());
    await service.settle();
    const usage = (await (await service.request("GET", "/web/usage", { token: half!.token, headers: DL })).json()) as any;
    assert.equal(usage.freePlan.tokensPerWeek, 2_500);
    // 2,500 real at the world's cachedTokenWeight (0.02): 160 counted; the 5,000 base is 321.
    assert.equal(usage.freePlan.countedLimit, 160);
    assert.equal(usage.freePlan.state, "used_up");
    assert.equal(usage.freePlan.percent, 100);
    const refused = await chat(service, half!.key);
    assert.equal(refused.status, 402);
    const error = ((await refused.json()) as any).error;
    assert.equal(error.code, "free_plan_limit");
    assert.match(error.message, /^Your Free week is used up: 4\.01K real tokens, 95% cached\. Your week resets Mon 00:00 UTC\./);
    await service.settle();
    const mails = service.calls.userEmail.filter((m) => String(m.to).includes("exp") && String(m.subject) === "your free plan tokens are used for this week");
    assert.equal(mails.length, 1, "free_100 sent once for the half-arm cap hit");
    assert.match(String(mails[0]!.text), /4\.01K/);
    // The /v1/me week says the half's 2.5M.
    const me = (await (await service.request("GET", "/v1/me?week=1", { token: half!.key })).json()) as any;
    assert.equal(me.week.tokensPerWeek, 2_500);
    assert.equal(me.week.leftAtMix, 0);

    // Full arm: the same first usage (286 counted) is not a cap hit (286 < 321, and 286 > 0.8 x 321): the 80%
    // notice lands on that first 200 and one more request is still served; the third is refused.
    const fullFirst = await chat(service, full!.key);
    assert.equal(fullFirst.status, 200, await fullFirst.clone().text());
    assert.match(fullFirst.headers.get("x-dl-notice") ?? "", /^Free plan: 89% of this week used/, "full arm: 80% notice at 89% of 321");
    const fullSecond = await chat(service, full!.key);
    assert.equal(fullSecond.status, 200, await fullSecond.clone().text());
    const fullThird = await chat(service, full!.key);
    assert.equal(fullThird.status, 402, "full arm is refused only at its own (higher) cap");
    const fullUsage = (await (await service.request("GET", "/web/usage", { token: full!.token, headers: DL })).json()) as any;
    assert.equal(fullUsage.freePlan.tokensPerWeek, 5_000);
    assert.equal(fullUsage.freePlan.countedLimit, 321);
  });
});
