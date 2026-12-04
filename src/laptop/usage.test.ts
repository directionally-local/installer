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
const freeMe = { login: "sina", plan: "free", pools: { deepseek: { realTokensPerWeek: 10_000_000, realUsedThisWeek: 3_200_000, remaining: 6_800_000, resetsAt: RESET } } };
const freeUsage = { plan: "none", models: [], resetsAt: RESET };

describe("dl usage", () => {
  it("shows a Free account's week from /v1/me's pools", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /@sina · Free/);
    assert.match(result.out, /DeepSeek {2}3\.2M of 10M used · 6\.8M left this week/);
    assert.match(result.out, /resets /);
    assert.equal(fake.calls.length, 2);
    assert.ok(fake.calls.every((call) => call.auth === "Bearer dl_sk_test"), "the key is sent to the service");
    assert.ok(!result.out.includes("dl_sk_test"), "the key is never printed");
  });

  it("shows a Plus account's per-model bars and the GPT-6 bonus from /v1/usage", async () => {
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
    assert.match(result.out, /DeepSeek {2}295M of 300M used · 5M left this week/);
    assert.match(result.out, /Kimi {6}300k of 1\.5M used · 1\.2M left this week/);
    assert.match(result.out, /GPT-6 bonus {2}\$7\.60 of \$10 left this week/);
  });

  it("says used up at the limit and clamps a reported overuse", async () => {
    const view = usageView({ login: "sina" }, { plan: "starter", models: [{ name: "DeepSeek", realLimit: 62_000_000, usedAtPlanMix: 62_000_000 }] });
    assert.match(usageText(view, { now: Date.parse(RESET) - 86_400_000 }), /62M of 62M used · used up/);
    const over = usageView({ login: "sina" }, { plan: "starter", models: [{ name: "DeepSeek", realLimit: 62_000_000, usedAtPlanMix: 70_000_000 }] });
    assert.equal(over.models[0]!.left, 0);
    assert.match(usageText(over), /used up/);
    assert.doesNotMatch(usageText(over), /left this week/);
  });

  it("takes the numbers from /v1/usage when both answers carry them", async () => {
    const me = { login: "sina", pools: { deepseek: { realTokensPerWeek: 10_000_000, realUsedThisWeek: 9_000_000 } } };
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

  it("names an expired or revoked key", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 401, body: { error: { code: "unauthorized" } } } });
    const result = await run([], { fetch: fake.fetch });
    assert.equal(result.code, 1);
    assert.match(result.err, /expired or revoked/);
    assert.match(result.err, /dl login/);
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
    assert.match(result.out, /3\.2M of 10M used/);
  });

  it("prints the view as JSON with --json", async () => {
    const fake = fakeFetch({ "GET /v1/me": { status: 200, body: freeMe }, "GET /v1/usage": { status: 200, body: freeUsage } });
    const result = await run(["--json"], { fetch: fake.fetch });
    assert.equal(result.code, 0, result.err);
    const view = JSON.parse(result.out);
    assert.equal(view.plan, "Free");
    assert.equal(view.models[0].name, "DeepSeek");
    assert.equal(view.models[0].limit, 10_000_000);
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

  it("answers --help, and a bad argument is an error", async () => {
    const help = await run(["--help"], { fetch: fakeFetch({}).fetch });
    assert.equal(help.code, 0);
    assert.match(help.out, /Usage: dl usage/);
    const bad = await run(["nonsense"], { fetch: fakeFetch({}).fetch });
    assert.equal(bad.code, 2);
    assert.match(bad.err, /Usage: dl usage/);
  });
});
