import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { usageCommand, usageText, usageView, type UsageDeps } from "./usage.js";

/** A fake service: answers by "METHOD path?query", recording each call's authorization header. */
function fakeFetch(answers: Record<string, { status: number; body: unknown }>, calls: Array<{ url: string; auth: string | null }> = []) {
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init.headers).get("authorization") });
    const u = new URL(url);
    const answer = answers[`${init.method ?? "GET"} ${u.pathname}${u.search}`] ?? answers[`${init.method ?? "GET"} ${u.pathname}`] ?? { status: 404, body: { error: { code: "not_found" } } };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}

const KEY = { key: "dl_sk_test", baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "2026-12-04T00:00:00.000Z" };

function run(args: string[], deps: UsageDeps) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
  return usageCommand(args, io, { env: { NO_COLOR: "1" }, terminal: false, dlKey: async () => KEY, ...deps }).then((code) => ({ code, out: out.join(""), err: err.join("") }));
}

const RESET = "2026-12-07T00:00:00.000Z";
/** A Free account's /v1/me as the service sends it: the plan week under `week` (used, limit, left),
 *  and DeepSeek's pool with no token cap (its dollar budget is the limit). */
const freeMe = {
  login: "sina",
  plan: "free",
  pools: { deepseek: { realTokensPerWeek: null, realUsedThisWeek: 3_200_000, remaining: null, resetsAt: RESET } },
  week: { tokensPerWeek: 10_000_000, usedAtMix: 3_200_000, leftAtMix: 6_800_000, resetsAt: RESET },
};
/** /v1/usage for a Free plan: no plan bars (its rows carry no limit and no used figure). */
const freeUsage = { plan: "none", models: [{ model: "deepseek/deepseek-v4.1-flash-1214", name: "deepseek/deepseek-v4.1-flash-1214", realLimit: null, usedAtPlanMix: null }], resetsAt: RESET };

describe("dl usage", () => {
  it("shows a Free account's week from /v1/me, used, limit and left as the service states them", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /@sina · Free/);
    assert.match(result.out, /DeepSeek {4}3\.2M of 10M used · 6\.8M left this week/);
    assert.match(result.out, /resets /);
    assert.equal(fake.calls.length, 2);
    assert.ok(fake.calls.every((call) => call.auth === "Bearer dl_sk_test"), "the key is sent to the service");
    assert.ok(!result.out.includes("dl_sk_test"), "the key is never printed");
  });

  it("shows a Plus account's per-model used and limit from /v1/usage, and the GPT-6 bonus", async () => {
    const usage = {
      plan: "plus",
      models: [
        { model: "deepseek/x", name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 295_000_000, countedUsed: 20_000_000 },
        { model: "moonshotai/kimi-k3.1-pro", name: "Kimi", realLimit: 1_500_000, usedAtPlanMix: 300_000, countedUsed: 20_000 },
      ],
      bonus: { enabled: true, granted: true, weeklyUsd: 10, leftUsd: 7.6 },
      resetsAt: RESET,
    };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: { login: "sina", plan: "free" } }, "GET /v1/usage": { status: 200, body: usage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /@sina · Plus/);
    assert.match(result.out, /DeepSeek {4}295M of 300M used\n/);
    assert.match(result.out, /Kimi {8}300k of 1\.5M used\n/);
    assert.match(result.out, /GPT-6 bonus \$7\.60 of \$10 left this week/);
    assert.doesNotMatch(result.out, /(DeepSeek|Kimi) [^\n]* left this week/, "no left figure is computed for a paid bar");
  });

  it("shows a near-limit week as the service sends it, without clamping", async () => {
    const me = { ...freeMe, week: { tokensPerWeek: 10_000_000, usedAtMix: 9_500_000, leftAtMix: 500_000, resetsAt: RESET } };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.match(result.out, /DeepSeek {4}9\.5M of 10M used · 500k left this week/);
  });

  it("does not clamp a reported overuse, and says used up at the limit", async () => {
    const atLimit = usageView({ login: "sina" }, { plan: "starter", models: [{ name: "DeepSeek", realLimit: 62_000_000, usedAtPlanMix: 62_000_000 }] });
    assert.match(usageText(atLimit), /62M of 62M used/);
    const over = usageView({ login: "sina" }, { plan: "starter", models: [{ name: "DeepSeek", realLimit: 62_000_000, usedAtPlanMix: 70_000_000 }] });
    assert.equal(over.models[0]!.used, 70_000_000);
    assert.equal(over.models[0]!.left, null, "left is never computed");
    assert.match(usageText(over), /70M of 62M used/);
    assert.doesNotMatch(usageText(over), /left this week/);
    // The service's own left of 0 is what says "used up".
    const week = usageView({ login: "sina", week: { tokensPerWeek: 62_000_000, usedAtMix: 62_000_000, leftAtMix: 0 } }, { plan: "starter" });
    assert.match(usageText(week), /62M of 62M used · used up/);
  });

  it("shows a just-reset week with nothing used, and the next reset", async () => {
    const me = { ...freeMe, week: { tokensPerWeek: 10_000_000, usedAtMix: 0, leftAtMix: 10_000_000, resetsAt: RESET } };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch, now: Date.parse("2026-12-01T00:00:00.000Z") });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /DeepSeek {4}0 of 10M used · 10M left this week/);
    assert.match(result.out, /resets Mon \d\d:\d\d \(your time\)/);
  });

  it("says unknown rather than guessing a number the service did not send", () => {
    const view = usageView({ login: "sina" }, { plan: "plus", models: [{ name: "Kimi", realLimit: 1_500_000 }, { name: "DeepSeek", usedAtPlanMix: 12_345 }] });
    assert.deepEqual(view.models, [
      { name: "Kimi", used: null, limit: 1_500_000, left: null },
      { name: "DeepSeek", used: 12_345, limit: null, left: null },
    ]);
    const text = usageText(view);
    assert.match(text, /Kimi {8}1\.5M limit · used unknown/);
    assert.match(text, /DeepSeek {4}12\.3k used this week/);
  });

  it("prints the service's DeepSeek test notice verbatim, where the DeepSeek row would be", () => {
    const notice = "deepseek: no weekly cap during this test. fair use applies, and heavy use can end the test early.";
    const view = { login: "alice", plan: "Plus", models: [], notice };
    assert.ok(usageText(view).includes(`  ${notice}\n`), usageText(view));
    assert.equal(usageView({ login: "alice" }, { plan: "plus", deepseekCapState: { notice } }).notice, notice);
  });

  it("shows the full shared free pool, the queue place and that their own allowance is untouched", async () => {
    const me = { ...freeMe, queue: { position: 3, etaAt: "2026-12-14T00:00:00.000Z", waiting: 1204 } };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch, now: Date.parse("2026-12-04T00:00:00.000Z") });
    assert.equal(result.code, 0, result.err);
    // The row does not claim tokens are left while every request is refused...
    assert.match(result.out, /DeepSeek {4}3\.2M of 10M used\n/);
    // ...the capacity line says the shared pool is full, when it opens, and their own week is intact.
    assert.match(result.out, /Free capacity is full this week\. It opens again Mon \d\d:\d\d \(your time\)\./);
    assert.match(result.out, /You're #3 in line \(1204 waiting\)\. Your own allowance is untouched: 6\.8M of 10M left this week\./);
    assert.doesNotMatch(result.out, /resets /, "the capacity line carries the reopen time");
  });

  it("shows the full shared free pool when the service zeroes every pool and sends no queue", async () => {
    const me = { ...freeMe, pools: { luna: { remaining: 0 }, sol: { remaining: 0 }, ...freeMe.pools }, queue: null };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /Free capacity is full this week\./);
    assert.match(result.out, /Your own allowance is untouched: 6\.8M of 10M left this week\./);
  });

  it("shows their own used-up week, not a full pool, when the service says nothing is left", async () => {
    const me = { ...freeMe, pools: { luna: { remaining: 0 }, sol: { remaining: 0 }, ...freeMe.pools }, week: { tokensPerWeek: 10_000_000, usedAtMix: 10_000_000, leftAtMix: 0, resetsAt: RESET } };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.out, /capacity is full/);
    assert.match(result.out, /10M of 10M used · used up/);
  });

  it("does not call a full GPT-6 pool the shared free cap when another pool still has room", async () => {
    const me = { ...freeMe, pools: { luna: { remaining: 0 }, sol: { remaining: 10_000_000 }, ...freeMe.pools }, queue: null };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.out, /capacity is full/);
    assert.match(result.out, /DeepSeek {4}3\.2M of 10M used · 6\.8M left this week/);
  });

  it("takes the numbers from /v1/usage when both answers carry them", async () => {
    const me = { login: "sina", plan: "free", week: { tokensPerWeek: 10_000_000, usedAtMix: 9_000_000, leftAtMix: 1_000_000 } };
    const usage = { plan: "plus", models: [{ name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 1_000_000 }] };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: usage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /1M of 300M used/);
    assert.doesNotMatch(result.out, /9M of 10M/);
  });

  it("asks for dl login when nothing is signed in, and never calls the service", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const result = await run([], { dlKey: async () => undefined, env: { NO_COLOR: "1", HOME: "/nonexistent" }, fetch: fakeFetch({}, calls).fetch });
    assert.equal(result.code, 1);
    assert.match(result.err, /dl login/);
    assert.equal(calls.length, 0);
  });

  it("uses Autopilot's saved free tier sign-in when dl has no key of its own", async () => {
    const home = await mkdtemp(join(tmpdir(), "dl-usage-"));
    try {
      await mkdir(join(home, ".config", "autopilot"), { recursive: true });
      await writeFile(join(home, ".config", "autopilot", "config.json"), JSON.stringify({ providers: { "directionally-local": { apiKey: "ap-token", baseUrl: "https://free.example.test", expiresAt: 9_999_999_999_999 } } }));
      const calls: Array<{ url: string; auth: string | null }> = [];
      const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } }, calls);
      const result = await run([], { dlKey: async () => undefined, env: { NO_COLOR: "1", HOME: home }, fetch: fake.fetch });
      assert.equal(result.code, 0, result.err);
      assert.match(result.out, /3\.2M of 10M used/);
      assert.ok(calls.every((call) => call.url.startsWith("https://free.example.test/")), "Autopilot's saved base URL is used");
      assert.ok(calls.every((call) => call.auth === "Bearer ap-token"), "Autopilot's token is sent");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("honours AUTOPILOT_DL_FREE_URL exactly as free-tier.ts does", async () => {
    const home = await mkdtemp(join(tmpdir(), "dl-usage-"));
    try {
      await mkdir(join(home, ".config", "autopilot"), { recursive: true });
      await writeFile(join(home, ".config", "autopilot", "config.json"), JSON.stringify({ providers: { "directionally-local": { apiKey: "ap-token", baseUrl: "https://free.example.test", expiresAt: 9_999_999_999_999 } } }));
      const calls: Array<{ url: string; auth: string | null }> = [];
      const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } }, calls);
      const env = { NO_COLOR: "1", HOME: home, AUTOPILOT_DL_FREE_URL: "https://staging.example.test/v1" };
      const result = await run([], { dlKey: async () => undefined, env, fetch: fake.fetch });
      assert.equal(result.code, 0, result.err);
      assert.ok(calls.every((call) => call.url.startsWith("https://staging.example.test/")), `AUTOPILOT_DL_FREE_URL wins over the saved base URL: ${calls.map((call) => call.url).join(", ")}`);
      assert.ok(calls.every((call) => !call.url.includes("/v1/v1/")), "the /v1 suffix is stripped once");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("skips an expired Autopilot sign-in", async () => {
    const home = await mkdtemp(join(tmpdir(), "dl-usage-"));
    try {
      await mkdir(join(home, ".config", "autopilot"), { recursive: true });
      await writeFile(join(home, ".config", "autopilot", "config.json"), JSON.stringify({ providers: { "directionally-local": { apiKey: "ap-token", expiresAt: 1 } } }));
      const calls: Array<{ url: string; auth: string | null }> = [];
      const result = await run([], { dlKey: async () => undefined, env: { NO_COLOR: "1", HOME: home }, fetch: fakeFetch({}, calls).fetch });
      assert.equal(result.code, 1);
      assert.match(result.err, /dl login/);
      assert.equal(calls.length, 0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("names an expired or revoked key (401) and sends them to dl login", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 401, body: { error: { code: "unauthorized" } } } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 1);
    assert.match(result.err, /expired or revoked/);
    assert.match(result.err, /dl login/);
  });

  it("tells a 403 not_invited account that no login will help", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 403, body: { error: { code: "not_invited", message: "This GitHub account isn't on the free tier." } } } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 1);
    assert.match(result.err, /isn't on the free tier/);
    assert.match(result.err, /dl\.new\/pricing/);
    assert.doesNotMatch(result.err, /dl login/);
  });

  it("still shows a paid account's usage when /v1/me refuses it as not_invited", async () => {
    const usage = { plan: "plus", models: [{ name: "DeepSeek", realLimit: 300_000_000, usedAtPlanMix: 1_000_000 }], resetsAt: RESET };
    const fake = fakeFetch({ "GET /v1/me": { status: 403, body: { error: { code: "not_invited" } } }, "GET /v1/usage": { status: 200, body: usage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /@your account · Plus/);
    assert.match(result.out, /1M of 300M used/);
  });

  it("reports a service error by status", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 500, body: {} } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 1);
    assert.match(result.err, /HTTP 500/);
  });

  it("reports an unreachable service", async () => {
    const result = await run([], {
      fetch: async () => {
        throw new Error("getaddrinfo ENOTFOUND");
      },
    });
    assert.equal(result.code, 1);
    assert.match(result.err, /Could not reach dl.new/);
  });

  it("still renders when the service has no /v1/usage (an older service)", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /3\.2M of 10M used · 6\.8M left this week/);
  });

  it("prints the view as JSON with --json", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run(["--json"], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    const view = JSON.parse(result.out);
    assert.equal(view.plan, "Free");
    assert.deepEqual(view.models[0], { name: "DeepSeek", used: 3_200_000, limit: 10_000_000, left: 6_800_000 });
    assert.equal(view.resetsAt, RESET);
  });

  it("prints the reset time in the caller's time zone", () => {
    const text = usageText(
      { login: "sina", plan: "Free", models: [], resetsAt: RESET },
      { now: Date.parse(RESET) - 86_400_000, timeZone: "UTC" },
    );
    assert.match(text, /resets Mon 00:00 \(your time\)/);
    assert.match(text, /Real tokens at the plan mix \(95\.5% caching applied\) · https:\/\/dl\.new\/account/);
  });

  it("shows top-ups when the account has them", async () => {
    const me = { ...freeMe, topupTokensLeft: 50_000_000, topupUsdLeft: 3.5 };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /50M tokens left/);
    assert.match(result.out, /\$3\.50 credit left/);
  });

  it("shows an admin grant in real tokens with its expiry, never the counted top-up line", async () => {
    const me = {
      ...freeMe,
      topupTokensLeft: 64_100_000,
      topupUsdLeft: 3.5,
      bonuses: [{ kind: "grant", label: "Grant from dl.new", realTokensLeft: 1_000_000_000, expiresAt: "2027-03-14T00:00:00.000Z", model: "deepseek/deepseek-v4.1-flash-1214" }],
    };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /Grant from dl\.new/);
    assert.match(result.out, /1B left · expires 14 Mar/);
    assert.doesNotMatch(result.out, /64\.1M/);
    assert.doesNotMatch(result.out, /Top-up\s+.*tokens left/);
    assert.match(result.out, /\$3\.50 credit left/);
  });

  it("shows multiple bonuses in the service's order, with B and M labels", async () => {
    const me = {
      ...freeMe,
      bonuses: [
        { kind: "grant", label: "Grant from dl.new", realTokensLeft: 1_000_000_000, expiresAt: "2027-03-14T00:00:00.000Z", model: "deepseek/deepseek-v4.1-flash-1214" },
        { kind: "pack", label: "Top-up pack", realTokensLeft: 1_500_000_000, expiresAt: "2027-04-02T00:00:00.000Z", model: "deepseek/deepseek-v4.1-flash-1214" },
        { kind: "bonus", label: "Bonus from dl.new", realTokensLeft: 500_000_000, expiresAt: "2027-05-01T00:00:00.000Z", model: null },
      ],
    };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    const grant = result.out.indexOf("Grant from dl.new");
    const pack = result.out.indexOf("Top-up pack");
    const bonus = result.out.indexOf("Bonus from dl.new");
    assert.ok(grant >= 0 && pack > grant && bonus > pack, result.out);
    assert.match(result.out, /1B left · expires 14 Mar/);
    assert.match(result.out, /1\.5B left · expires 2 Apr/);
    assert.match(result.out, /500M left · expires 1 May/);
  });

  it("skips the counted top-up line when the service sends an empty bonuses array", async () => {
    const me = { ...freeMe, topupTokensLeft: 64_100_000, bonuses: [] };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.out, /64\.1M/);
    assert.doesNotMatch(result.out, /tokens left/);
  });

  it("includes bonuses in --json and drops invalid rows", async () => {
    const bonuses = [
      { kind: "grant", label: "Grant from dl.new", realTokensLeft: 1_000_000_000, expiresAt: "2027-03-14T00:00:00.000Z", model: "deepseek/deepseek-v4.1-flash-1214" },
      { kind: "grant", label: "", realTokensLeft: 1, expiresAt: "2027-03-14T00:00:00.000Z" },
      { kind: "grant", label: "Bad", realTokensLeft: -1, expiresAt: "2027-03-14T00:00:00.000Z" },
      { kind: "grant", label: "Bad date", realTokensLeft: 1, expiresAt: "not-a-date" },
    ];
    const me = { ...freeMe, bonuses };
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: me }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run(["--json"], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    const view = JSON.parse(result.out);
    assert.deepEqual(view.bonuses, [bonuses[0]]);
  });

  it("answers --help, and a bad argument is an error", async () => {
    const help = await run(["--help"], { fetch: fakeFetch({}).fetch });
    assert.equal(help.code, 0);
    assert.match(help.out, /Usage: dl usage/);
    const bad = await run(["nonsense"], { fetch: fakeFetch({}).fetch });
    assert.equal(bad.code, 2);
    assert.match(bad.err, /Usage: dl usage/);
  });

  it("renders a null DeepSeek limit as a used figure, never a bar (the uncapped test state)", () => {
    const view = { login: "alice", plan: "Plus", models: [{ name: "DeepSeek", used: 3_200_000, limit: null, left: null }] };
    const text = usageText(view);
    assert.match(text, /3\.2M used this week/);
    assert.doesNotMatch(text, / of /, "no bar while the service sends no limit (0.82.x behaves the same)");
  });

});
