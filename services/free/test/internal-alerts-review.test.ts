import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, NOW, type Service } from "./harness.js";
import { PRODUCT_ENG_OWNER_MENTION } from "../src/alerts.js";
import { modelKey } from "../src/providers.js";
import { modelById } from "../src/models.js";

const { runInternalAlerts, runUpstreamSafety } = await import("../src/app.js");
const PRODUCT = "https://product-eng.test/hook";
const SAFETY = "https://safety.test/hook";
const ENV = {
  PRODUCT_ENG_WEBHOOK_URL: PRODUCT, SLACK_ALERT_WEBHOOK_URL: SAFETY,
  ALERT_WEBHOOK_URL: "https://legacy-alerts.test/hook",
  OPENRELAY_API_KEY: "sk_test_dummy", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL,
  LUMINAL_API_KEY: "sk_test_dummy",
};
function capture() {
  const posts: Array<{ url: string; text: string }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    posts.push({ url: String(url), text: String(init?.body) });
    return new Response("ok");
  };
  return { posts, fetcher };
}
function db(service: Service) {
  service.directory();
  return service.namespaces.DIRECTORY!.instances.get("directory")!.state.db;
}
function request(upstream: "openrelay" | "luminal", outcome: "ok" | "timeout" | "error", at = NOW) {
  return { githubId: 7, isAdmin: false, at, model: MODEL, promptTokens: 1, completionTokens: 0, cachedTokens: 0, chargedTokens: 1, costUsd: 0,
    status: outcome === "ok" ? "ok" : outcome === "timeout" ? "upstream_timeout" : "upstream_error", latencyMs: 1,
    upstream, upstreamOutcome: outcome, upstreamError: outcome !== "ok" };
}
async function burst(service: Service, upstream: "openrelay" | "luminal") {
  for (let i = 0; i < 20; i++) await service.directory().recordRequest(request(upstream, i < 5 ? "timeout" : i < 8 ? "error" : "ok"));
}

describe("ENG-821 review: product-eng pages", () => {
  it("posts and dedupes incidents and recovery to product-eng with Ash, awaiting Slack", async () => {
    const service = await createService({ ...ENV, OPENRELAY_API_KEY: "", LUMINAL_API_KEY: "", OPENAI_API_KEY: "", OPENROUTER_API_KEY: "" });
    const { posts, fetcher } = capture();
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const posting = new Promise<void>((resolve) => { started = resolve; });
    let first = true;
    const delayed: typeof fetch = async (url, init) => {
      if (String(url) === PRODUCT && first) { first = false; started(); await blocked; }
      return fetcher(url, init);
    };
    let finished = false;
    const run = runInternalAlerts(service.env as never, delayed, () => NOW).then(() => { finished = true; });
    await posting;
    assert.equal(finished, false, "cron must not return before Slack settles");
    release();
    await run;
    const pages = () => posts.filter((p) => p.url === PRODUCT);
    assert.ok(pages().some((p) => p.text.includes("zero usable providers") && p.text.includes(MODEL)));
    assert.ok(pages().every((p) => p.text.includes(PRODUCT_ENG_OWNER_MENTION)));
    const count = posts.length;
    await runInternalAlerts(service.env as never, fetcher, () => NOW + 1);
    assert.equal(posts.length, count);
    service.env.LUMINAL_API_KEY = "sk_test_dummy";
    await runInternalAlerts(service.env as never, fetcher, () => NOW + 2);
    assert.equal(pages().filter((p) => p.text.includes("usable provider restored") && p.text.includes("(" + MODEL + ")")).length, 1);
    const recovered = posts.length;
    await runInternalAlerts(service.env as never, fetcher, () => NOW + 3);
    assert.equal(posts.length, recovered);
  });

  it("posts provider and model weekly 80/100 budget pages to product-eng once", async () => {
    const service = await createService(ENV);
    const dir = service.directory();
    await dir.updateOverrides([
      { key: "providerWeeklyCredit.openrelay", value: 10 },
      { key: "modelWeeklyCredit.openrelay." + modelKey(modelById(MODEL)!), value: 10 },
    ], { githubId: 1, login: "test", now: NOW });
    const { posts, fetcher } = capture();
    // ENG-1180: gate() memoises its provider spend for 2 s (GATE_MEMO_TTL_MS); each round reads
    // the spend recorded before it, so give the 100% round a clock past that window.
    let round = 0;
    for (const [usd, threshold] of [[8, "80%"], [2, "100%"]] as const) {
      await dir.recordRequest({ ...request("openrelay", "ok", NOW + usd), creditUsd: usd });
      const at = NOW + 10 + round++ * 2_000;
      await runInternalAlerts(service.env as never, fetcher, () => at);
      const pages = posts.filter((p) => p.url === PRODUCT && p.text.includes("weekly credit budget " + threshold));
      assert.equal(pages.length, 2, "provider and model allocation each page");
      assert.ok(pages.every((p) => p.text.includes(PRODUCT_ENG_OWNER_MENTION)));
      const count = posts.length;
      await runInternalAlerts(service.env as never, fetcher, () => NOW + 11);
      assert.equal(posts.length, count);
    }
  });
});

describe("ENG-821 review: optional timeout reporting", () => {
  for (const mode of ["absent", "throws"] as const) {
    it("applies a queued safety decision before optional reporting is " + mode, async () => {
      const service = await createService(ENV);
      const dir = service.directory();
      db(service).prepare("INSERT INTO auto_pause (upstream, model, at, queue_id) VALUES (?, ?, ?, ?)").run("openrelay", MODEL, NOW, NOW);
      let appliedBeforeReport = false;
      if (mode === "absent") Object.defineProperty(dir, "upstreamFailureBreakdown", { value: undefined });
      else dir.upstreamFailureBreakdown = async () => {
        appliedBeforeReport = (await dir.overrides())["providerStatus.openrelay"] === "paused";
        throw new Error("report unavailable");
      };
      await runUpstreamSafety(service.env as never, capture().fetcher, () => NOW);
      assert.equal((await dir.overrides())["providerStatus.openrelay"], "paused");
      if (mode === "throws") assert.equal(appliedBeforeReport, true, "safety applied before reporting starts");
      assert.deepEqual(await dir.takeAutoPauseQueue(NOW), []);
    });
  }

  it("applies queued safety while optional reporting is still pending", async () => {
    const service = await createService(ENV);
    const dir = service.directory();
    db(service).prepare("INSERT INTO auto_pause (upstream, model, at, queue_id) VALUES (?, ?, ?, ?)").run("openrelay", MODEL, NOW, NOW);
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const reporting = new Promise<void>((resolve) => { started = resolve; });
    dir.upstreamFailureBreakdown = async () => { started(); await blocked; return []; };
    const run = runUpstreamSafety(service.env as never, capture().fetcher, () => NOW);
    await reporting;
    try {
      assert.equal((await dir.overrides())["providerStatus.openrelay"], "paused");
      assert.deepEqual(await dir.takeAutoPauseQueue(NOW), []);
    } finally { release(); await run; }
  });

  it("separates content-head deadlines from first-byte timeouts and provider failures", async () => {
    const service = await createService(ENV);
    const dir = service.directory();
    await dir.recordRequest(request("openrelay", "timeout"));
    await dir.recordRequest({ ...request("openrelay", "timeout", NOW + 1), ttfbMs: 5 });
    await dir.recordRequest(request("openrelay", "error", NOW + 2));
    assert.deepEqual(await dir.upstreamFailureBreakdown(NOW + 2), [{ upstream: "openrelay", model: MODEL, timeouts: 1, providerFailures: 1, contentTimeouts: 1 }]);
    const { posts, fetcher } = capture();
    await runUpstreamSafety(service.env as never, fetcher, () => NOW + 2);
    const page = posts.find((p) => p.url === PRODUCT);
    assert.ok(page?.text.includes("our first-byte timeouts: 1; provider failures/rate limits: 1; our content-head timeouts: 1"));
    const failures = db(service).prepare("SELECT SUM(failures) AS n FROM upstream_failure_minutes").get() as { n: number };
    assert.equal(failures.n, 3, "safety counts every failure, unchanged");
  });

  it("keeps correlated-failure details in Slack without duplicate timeout pages", async () => {
    const service = await createService(ENV);
    await burst(service, "openrelay");
    await burst(service, "luminal");
    const { posts, fetcher } = capture();
    await runUpstreamSafety(service.env as never, fetcher, () => NOW);
    const safety = posts.filter((p) => p.url === SAFETY);
    assert.equal(safety.length, 1);
    assert.ok(safety[0]!.text.includes("nothing paused"));
    for (const upstream of ["openrelay", "luminal"]) assert.ok(safety[0]!.text.includes(upstream + " / " + MODEL + ": our first-byte timeouts: 5; provider failures/rate limits: 3"));
    assert.equal(posts.filter((p) => p.url === PRODUCT).length, 0);
    const count = posts.length;
    await runUpstreamSafety(service.env as never, fetcher, () => NOW + 1);
    assert.equal(posts.length, count);
    assert.equal((await service.directory().overrides())["providerStatus.openrelay"], undefined);
    assert.deepEqual(await service.directory().takeAutoPauseQueue(NOW), []);
  });

  it("observes timeouts between ten-minute cron ticks without changing the two-minute safety window", async () => {
    const service = await createService(ENV);
    const dir = service.directory();
    await dir.recordRequest(request("openrelay", "timeout", NOW - 8 * 60_000));
    assert.deepEqual(await dir.upstreamFailureBreakdown(NOW), []);
    assert.equal((await dir.checkUpstreamSafety(NOW)).decisions.length, 0);
    const { posts, fetcher } = capture();
    await runUpstreamSafety(service.env as never, fetcher, () => NOW);
    assert.equal(posts.filter((p) => p.url === PRODUCT && p.text.includes("our first-byte timeouts: 1")).length, 1);
  });

  it("sends timeout-only observations to product-eng Slack only, not email or legacy alerts", async () => {
    const service = await createService({ ...ENV, ALERT_EMAIL_TO: "owner@example.com" }, { email: true });
    const dir = service.directory();
    await dir.recordRequest(request("openrelay", "timeout"));
    const { posts, fetcher } = capture();
    await runUpstreamSafety(service.env as never, fetcher, () => NOW);
    const product = posts.filter((p) => p.url === PRODUCT);
    assert.equal(product.length, 1);
    assert.ok(product[0]!.text.includes("our first-byte timeouts: 1"));
    assert.equal(service.calls.emails.length, 0, "observational timeout notice must not email ALERT_EMAIL_TO");
    assert.equal(service.calls.webhooks.filter((w) => JSON.stringify(w.body).includes("first-byte timeouts")).length, 0, "observational timeout notice must not hit ALERT_WEBHOOK_URL");
  });

  it("pages timeout-only observations without auto-pause, dedupes, and rearms", async () => {
    const service = await createService(ENV);
    const dir = service.directory();
    await dir.recordRequest(request("openrelay", "timeout"));
    assert.equal((await dir.checkUpstreamSafety(NOW)).decisions.length, 0);
    const { posts, fetcher } = capture();
    const pages = () => posts.filter((p) => p.url === PRODUCT);
    await runUpstreamSafety(service.env as never, fetcher, () => NOW);
    assert.equal(pages().length, 1);
    assert.ok(pages()[0]!.text.includes(PRODUCT_ENG_OWNER_MENTION));
    assert.ok(pages()[0]!.text.includes("our first-byte timeouts: 1; provider failures/rate limits: 0"));
    await runUpstreamSafety(service.env as never, fetcher, () => NOW + 1);
    assert.equal(pages().length, 1);
    const later = NOW + 16 * 60_000;
    await dir.recordRequest(request("openrelay", "timeout", later));
    await runUpstreamSafety(service.env as never, fetcher, () => later);
    assert.equal(pages().length, 2);
    assert.equal((await dir.overrides())["providerStatus.openrelay"], undefined);
  });

  it("still pages timeouts when the correlated-failure guard suppressed its page", async () => {
    const service = await createService(ENV);
    await service.directory().claimGuardAlert("correlated-failure", NOW, 15 * 60_000);
    await burst(service, "openrelay");
    await burst(service, "luminal");
    const { posts, fetcher } = capture();
    await runUpstreamSafety(service.env as never, fetcher, () => NOW + 1);
    assert.equal(posts.filter((p) => p.url === SAFETY).length, 0);
    assert.equal(posts.filter((p) => p.url === PRODUCT).length, 2);
    const count = posts.length;
    await runUpstreamSafety(service.env as never, fetcher, () => NOW + 2);
    assert.equal(posts.length, count);
    assert.deepEqual(await service.directory().takeAutoPauseQueue(NOW), []);
  });

  it("reads indexed bounded minute observations, excluding stale/future/abandoned attempts", async () => {
    const service = await createService(ENV);
    const dir = service.directory();
    for (const at of [NOW - 61 * 60_000, NOW - 2 * 60_000, NOW - 60_000, NOW, NOW + 60_000]) await dir.recordRequest(request("openrelay", "timeout", at));
    await dir.recordRequest({ ...request("luminal", "timeout"), status: "abandoned" });
    assert.deepEqual(await dir.upstreamFailureBreakdown(NOW), [{ upstream: "openrelay", model: MODEL, timeouts: 2, providerFailures: 0 }]);
    const minute = Math.floor(NOW / 60_000);
    const plan = db(service).prepare("EXPLAIN QUERY PLAN SELECT upstream, model, SUM(timeouts), SUM(provider_failures) FROM upstream_failure_observations WHERE minute > ? AND minute <= ? GROUP BY upstream, model").all(minute - 2, minute);
    assert.match(JSON.stringify(plan), /SEARCH upstream_failure_observations USING PRIMARY KEY/);
    assert.equal(db(service).prepare("SELECT 1 FROM upstream_failure_observations WHERE minute < ?").all(minute - 60).length, 0);
  });
});
