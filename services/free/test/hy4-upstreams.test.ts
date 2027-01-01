import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, NOW, type Service } from "./harness.js";
import { PROBE_CRON } from "../src/probes.js";
import { policyOf, type Policy } from "../src/queue.js";
import { readFreeConfig, type Upstream } from "../src/config.js";
import { modelById, upstreamsOf } from "../src/models.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-604: Hy4.1 Flash gets Fireworks as its second upstream, and Fireworks' prepaid balance gets a
 * low-balance alert. Hy4 is still DeepInfra's model (same id, wire id and list prices); Fireworks
 * is a backup every plan fails over to when DeepInfra fails or is paused, and the Fireworks
 * allowlist (the Fast DeepSeek pilot) does not gate that failover. The alert is checked on the
 * 10-minute cron, posts to #product-eng at most once an hour while the balance stays under
 * `providerLowBalance.fireworks` ($10 by default), and can be forced through the admin endpoint.
 */

const HY4 = "tencent/hy4.1-flash";
const HY4_WIRE = "tencent/Hy4.1-flash";
const FIREWORKS_HY4_WIRE = "accounts/fireworks/models/hy4p1-flash";
const DEEPSEEK_FIREWORKS_WIRE = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
const DI_KEY = "di_test_secret";
const FW_KEY = "fw_test_secret";
const HOOK = "https://hooks.slack.com/services/test";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
/** DeepInfra and Fireworks with a key and on. */
const ON = { DEEPINFRA_API_KEY: DI_KEY, DEEPINFRA_STATUS: "on", FIREWORKS_API_KEY: FW_KEY, FIREWORKS_STATUS: "on" };
/** 100 fresh in at $0.056, 10 out at $0.2248 per million tokens (DeepInfra's 20%-off Hy4.1 bill). */
const EXPECTED_CREDIT = (100 * 0.056 + 10 * 0.2248) / 1e6;
/** The same request on Fireworks, billed at list: $0.07 in, $0.281 out. */
const FIREWORKS_CREDIT = (100 * 0.07 + 10 * 0.281) / 1e6;

let ips = 0;
const ip = () => `10.21.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; admin: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "oa_test_secret", LUMINAL_API_KEY: "lum_test_secret", ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token, admin };
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function rows(service: Service): Array<Record<string, any>> {
  return db(service).prepare("SELECT model, upstream, status, credit_usd, cost_usd FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

function policy(service: Service): Policy {
  return policyOf(readFreeConfig(service.env as unknown as Record<string, unknown>));
}

/** One request in the log, as the chat path records it (spend-runway.test.ts's helper). */
async function record(service: Service, input: { upstream: Upstream; usd: number; at?: number; githubId?: number; isAdmin?: boolean; paid?: boolean; model?: string }): Promise<unknown> {
  const cash = input.upstream === "openrouter";
  return service.directory().recordRequest(
    {
      githubId: input.githubId ?? 500,
      isAdmin: input.isAdmin ?? false,
      at: input.at ?? NOW,
      model: input.model ?? MODEL,
      promptTokens: 1,
      completionTokens: 1,
      cachedTokens: 0,
      chargedTokens: 2,
      costUsd: cash ? input.usd : 0,
      status: "ok",
      latencyMs: 1,
      upstream: input.upstream,
      creditUsd: cash ? 0 : input.usd,
      ...(input.paid ? { paid: true } : {}),
    },
    policy(service),
  );
}

async function tick(service: Service, at = service.clock.now): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: PROBE_CRON, scheduledTime: at }, service.env as never);
}

const slackTexts = (service: Service) => service.calls.webhooks.map((hook) => String(hook.body.text));
const lowBalanceTexts = (service: Service) => slackTexts(service).filter((text) => text.includes("Fireworks balance low"));

const rateLimited = () => Response.json({ error: { message: "busy" } }, { status: 429, headers: { "retry-after": "3" } });

describe("Hy4.1 Flash upstreams: settings", () => {
  it("keeps DeepInfra as its own provider and adds Fireworks second", () => {
    const hy4 = modelById(HY4)!;
    assert.equal(hy4.name, "Hy4.1 Flash");
    assert.deepEqual([hy4.provider, hy4.upstreamModel], ["deepinfra", HY4_WIRE]);
    assert.deepEqual(hy4.prices, { input: 0.056, cached: 0.0024, output: 0.2248 });
    const upstreams = upstreamsOf(hy4);
    // ENG-1223: OpenRouter is the last backup, an allowlisted pilot only.
    assert.deepEqual(upstreams.map((upstream) => upstream.provider), ["deepinfra", "fireworks", "openrouter"]);
    const fireworks = upstreams[1]!;
    assert.equal(fireworks.upstreamModel, FIREWORKS_HY4_WIRE);
    assert.deepEqual(fireworks.creditPrices, { input: 0.07, cached: 0.003, output: 0.281 });
  });

  it("lists Hy4, DeepSeek and the Ultra Fast entry in the default providerModels.fireworks", () => {
    const config = readFreeConfig({ ...BASE_ENV });
    assert.deepEqual(config["providerModels.fireworks"], [MODEL, "deepseek/deepseek-v4.1-flash-ultrafast", HY4]);
  });
});

describe("Hy4.1 Flash upstreams: routing", () => {
  it("DeepInfra serves Hy4 normally, at its own wire id and list prices", async () => {
    const { service, token } = await member(ON);
    const response = await chat(service, token, HY4);
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(service.calls.deepinfra.length, 1);
    assert.equal(service.calls.deepinfra[0]!.body.model, HY4_WIRE);
    assert.equal(service.calls.fireworks.length, 0);
    const [row] = rows(service);
    assert.deepEqual([row!.model, row!.upstream, row!.status], [HY4, "deepinfra", "ok"]);
    assert.ok(Math.abs(row!.credit_usd - EXPECTED_CREDIT) < 1e-12);
  });

  it("DeepInfra failing before any bytes: Fireworks serves, and its spend is counted", async () => {
    const { service, token } = await member(ON);
    service.setDeepInfra(rateLimited);
    const response = await chat(service, token, HY4);
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(service.calls.fireworks.length, 1);
    assert.equal(service.calls.fireworks[0]!.body.model, FIREWORKS_HY4_WIRE);
    assert.equal(service.calls.fireworks[0]!.headers.authorization, `Bearer ${FW_KEY}`);
    const served = rows(service).find((row) => row.status === "ok")!;
    assert.deepEqual([served.model, served.upstream, served.status], [HY4, "fireworks", "ok"]);
    assert.ok(Math.abs(served.credit_usd - FIREWORKS_CREDIT) < 1e-12);
    const spend = db(service).prepare("SELECT provider, SUM(credit_usd) AS used FROM provider_credit_weeks GROUP BY provider").all() as Array<{ provider: string; used: number }>;
    const fireworks = spend.find((row) => row.provider === "fireworks");
    assert.ok(fireworks && Math.abs(fireworks.used - FIREWORKS_CREDIT) < 1e-12, JSON.stringify(spend));
  });

  it("DeepInfra paused: Fireworks serves all Hy4 traffic", async () => {
    const { service, token } = await member({ ...ON, DEEPINFRA_STATUS: "paused" });
    const response = await chat(service, token, HY4);
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(service.calls.deepinfra.length, 0);
    assert.equal(service.calls.fireworks.length, 1);
    assert.equal(service.calls.fireworks[0]!.body.model, FIREWORKS_HY4_WIRE);
    const [row] = rows(service);
    assert.deepEqual([row!.model, row!.upstream, row!.status], [HY4, "fireworks", "ok"]);
  });

  it("the allowlist does not gate Hy4's failover, and DeepSeek stays off Fireworks", async () => {
    const { service, token } = await member({ ...ON, FIREWORKS_ALLOWLIST: "200" });
    service.setDeepInfra(rateLimited);
    const hy4 = await chat(service, token, HY4);
    assert.equal(hy4.status, 200);
    await hy4.text();
    assert.equal(service.calls.fireworks.length, 1);
    assert.equal(service.calls.fireworks[0]!.body.model, FIREWORKS_HY4_WIRE);

    const deepseek = await chat(service, token, MODEL);
    assert.equal(deepseek.status, 200);
    await deepseek.text();
    assert.ok(!service.calls.fireworks.some((call) => call.body.model === DEEPSEEK_FIREWORKS_WIRE), JSON.stringify(service.calls.fireworks.map((call) => call.body.model)));
    const deepseekRow = rows(service).filter((row) => row.model === MODEL).at(-1)!;
    assert.notEqual(deepseekRow.upstream, "fireworks");
  });

  it("Fireworks out of credit: Hy4 is not served by it", async () => {
    // Luminal is out of credit too, so the DeepSeek fallback can't mask the case: the request
    // fails rather than being served by Fireworks.
    const { service, token } = await member({ ...ON, FIREWORKS_CREDIT_USD: "0", LUMINAL_CREDIT_USD: "0" });
    service.setDeepInfra(rateLimited);
    const response = await chat(service, token, HY4);
    assert.equal(service.calls.fireworks.length, 0);
    assert.notEqual(response.status, 200);
  });
});

describe("Fireworks low balance: the 10-minute cron", () => {
  const lowBalance = (vars: Record<string, string> = {}) => createService({ FIREWORKS_CREDIT_USD: "40", FIREWORKS_LOW_BALANCE_USD: "10", SLACK_ALERT_WEBHOOK_URL: HOOK, ...vars });

  it("posts once an hour while the balance stays under, and again after the window", async () => {
    const service = await lowBalance();
    await record(service, { upstream: "fireworks", usd: 35, model: HY4 });
    await tick(service);
    const sent = lowBalanceTexts(service);
    assert.equal(sent.length, 1, sent.join("\n"));
    assert.ok(sent[0]!.startsWith("<@U0CM8BFKG85> "), sent[0]);
    assert.match(sent[0]!, /Fireworks balance low/);
    // Ten minutes later the hourly window still holds.
    await tick(service, NOW + 10 * 60_000);
    assert.equal(lowBalanceTexts(service).length, 1);
    // Past the window, the balance still under: posted again.
    service.clock.now = NOW + 61 * 60_000;
    await tick(service);
    assert.equal(lowBalanceTexts(service).length, 2);
  });

  it("posts nothing while the balance is above the threshold", async () => {
    const service = await lowBalance();
    await tick(service);
    assert.equal(lowBalanceTexts(service).length, 0);
  });

  it("posts nothing with the alert off (threshold 0), even past the credit", async () => {
    const service = await lowBalance({ FIREWORKS_LOW_BALANCE_USD: "0" });
    await record(service, { upstream: "fireworks", usd: 45, model: HY4 });
    await tick(service);
    assert.equal(lowBalanceTexts(service).length, 0);
  });
});

describe("Fireworks low balance: real balance API (ENG-767)", () => {
  const BALANCE_URL = "https://api.fireworks.ai/v1/accounts/dlnew/balance";
  // 212,764,940 nanos = 0.21276494 USD, so 233 units + nanos / 1e9 rounds to 233.212765.
  const realBalance = () => Response.json({ money: { currencyCode: "USD", units: "233", nanos: 212764940 } });

  it("reports the real balance from the API, reads credit as used + balance, and posts nothing above the threshold", async () => {
    const service = await createService({ FIREWORKS_API_KEY: FW_KEY, FIREWORKS_CREDIT_USD: "40", FIREWORKS_LOW_BALANCE_USD: "10", SLACK_ALERT_WEBHOOK_URL: HOOK });
    const admin = await adminCookie(service);
    await record(service, { upstream: "fireworks", usd: 35, model: HY4 });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    service.setExternalFetch((url, init) => {
      calls.push({ url, init });
      if (url === BALANCE_URL) return realBalance();
      throw new Error(`unexpected fetch ${url}`);
    });
    const response = await service.request("POST", "/admin/provider-low-balance/check", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { checks: Array<Record<string, any>> };
    assert.deepEqual(body.checks[0], { provider: "fireworks", creditUsd: 268.212765, usedUsd: 35, balanceUsd: 233.212765, thresholdUsd: 10, below: false, posted: false });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, BALANCE_URL);
    assert.equal(calls[0]!.init.method, "GET");
    const headers = new Headers(calls[0]!.init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${FW_KEY}`);
    assert.equal(headers.get("accept"), "application/json");
    assert.equal(lowBalanceTexts(service).length, 0);
  });

  it("alerts with the real balance when the threshold is above it", async () => {
    const service = await createService({ FIREWORKS_API_KEY: FW_KEY, FIREWORKS_CREDIT_USD: "40", FIREWORKS_LOW_BALANCE_USD: "300", SLACK_ALERT_WEBHOOK_URL: HOOK });
    const admin = await adminCookie(service);
    await record(service, { upstream: "fireworks", usd: 35, model: HY4 });
    service.setExternalFetch((url) => {
      assert.equal(url, BALANCE_URL);
      return realBalance();
    });
    const response = await service.request("POST", "/admin/provider-low-balance/check", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { checks: Array<Record<string, any>> };
    assert.deepEqual(body.checks[0], { provider: "fireworks", creditUsd: 268.212765, usedUsd: 35, balanceUsd: 233.212765, thresholdUsd: 300, below: true, posted: true });
    const sent = lowBalanceTexts(service);
    assert.equal(sent.length, 1, sent.join("\n"));
    assert.ok(sent[0]!.includes("$233.21"), sent[0]);
  });

  it("reads a $0.00 balance whose zero fields protobuf JSON leaves out, and alerts", async () => {
    const service = await createService({ FIREWORKS_API_KEY: FW_KEY, FIREWORKS_CREDIT_USD: "40", FIREWORKS_LOW_BALANCE_USD: "10", SLACK_ALERT_WEBHOOK_URL: HOOK });
    const admin = await adminCookie(service);
    await record(service, { upstream: "fireworks", usd: 35, model: HY4 });
    service.setExternalFetch((url) => {
      assert.equal(url, BALANCE_URL);
      return Response.json({ money: { currencyCode: "USD" } });
    });
    const response = await service.request("POST", "/admin/provider-low-balance/check", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { checks: Array<Record<string, any>> };
    assert.deepEqual(body.checks[0], { provider: "fireworks", creditUsd: 35, usedUsd: 35, balanceUsd: 0, thresholdUsd: 10, below: true, posted: true });
    const sent = lowBalanceTexts(service);
    assert.equal(sent.length, 1, sent.join("\n"));
    assert.ok(sent[0]!.includes("$0 left"), sent[0]);
  });

  it("falls back to credit minus used on a non-200 response", async () => {
    const service = await createService({ FIREWORKS_API_KEY: FW_KEY, FIREWORKS_CREDIT_USD: "40", FIREWORKS_LOW_BALANCE_USD: "10", SLACK_ALERT_WEBHOOK_URL: HOOK });
    const admin = await adminCookie(service);
    await record(service, { upstream: "fireworks", usd: 35, model: HY4 });
    service.setExternalFetch((url) => {
      assert.equal(url, BALANCE_URL);
      return new Response("boom", { status: 500 });
    });
    const response = await service.request("POST", "/admin/provider-low-balance/check", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { checks: Array<Record<string, any>> };
    assert.deepEqual(body.checks[0], { provider: "fireworks", creditUsd: 40, usedUsd: 35, balanceUsd: 5, thresholdUsd: 10, below: true, posted: true });
  });

  it("falls back to credit minus used when the fetch throws, without throwing", async () => {
    const service = await createService({ FIREWORKS_API_KEY: FW_KEY, FIREWORKS_CREDIT_USD: "40", FIREWORKS_LOW_BALANCE_USD: "10", SLACK_ALERT_WEBHOOK_URL: HOOK });
    const admin = await adminCookie(service);
    await record(service, { upstream: "fireworks", usd: 35, model: HY4 });
    service.setExternalFetch((url) => {
      assert.equal(url, BALANCE_URL);
      throw new Error("network down");
    });
    const response = await service.request("POST", "/admin/provider-low-balance/check", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { checks: Array<Record<string, any>> };
    assert.deepEqual(body.checks[0], { provider: "fireworks", creditUsd: 40, usedUsd: 35, balanceUsd: 5, thresholdUsd: 10, below: true, posted: true });
  });

  it("uses the old formula without calling the balance endpoint when FIREWORKS_API_KEY is unset", async () => {
    const service = await createService({ FIREWORKS_CREDIT_USD: "40", FIREWORKS_LOW_BALANCE_USD: "10", SLACK_ALERT_WEBHOOK_URL: HOOK });
    const admin = await adminCookie(service);
    await record(service, { upstream: "fireworks", usd: 35, model: HY4 });
    const calls: string[] = [];
    service.setExternalFetch((url) => {
      calls.push(url);
      throw new Error(`unexpected fetch ${url}`);
    });
    const response = await service.request("POST", "/admin/provider-low-balance/check", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { checks: Array<Record<string, any>> };
    assert.deepEqual(body.checks[0], { provider: "fireworks", creditUsd: 40, usedUsd: 35, balanceUsd: 5, thresholdUsd: 10, below: true, posted: true });
    assert.deepEqual(calls, []);
  });
});

describe("Fireworks low balance: the admin check", () => {
  it("reports the numbers and posts even inside the hourly window", async () => {
    const service = await createService({ FIREWORKS_CREDIT_USD: "40", FIREWORKS_LOW_BALANCE_USD: "10", SLACK_ALERT_WEBHOOK_URL: HOOK });
    const admin = await adminCookie(service);
    await record(service, { upstream: "fireworks", usd: 35, model: HY4 });
    await tick(service);
    assert.equal(lowBalanceTexts(service).length, 1);
    // A minute after the cron: force skips the window and posts again.
    service.clock.now = NOW + 60_000;
    const response = await service.request("POST", "/admin/provider-low-balance/check", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { checks: Array<Record<string, any>> };
    assert.equal(body.checks.length, 1);
    assert.deepEqual(body.checks[0], { provider: "fireworks", creditUsd: 40, usedUsd: 35, balanceUsd: 5, thresholdUsd: 10, below: true, posted: true });
    assert.equal(lowBalanceTexts(service).length, 2);
  });

  it("reports below: false and posts nothing when the threshold is under the balance", async () => {
    const service = await createService({ FIREWORKS_CREDIT_USD: "40", FIREWORKS_LOW_BALANCE_USD: "1", SLACK_ALERT_WEBHOOK_URL: HOOK });
    const admin = await adminCookie(service);
    await record(service, { upstream: "fireworks", usd: 35, model: HY4 });
    const response = await service.request("POST", "/admin/provider-low-balance/check", { headers: { cookie: admin } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { checks: Array<Record<string, any>> };
    assert.deepEqual(body.checks[0], { provider: "fireworks", creditUsd: 40, usedUsd: 35, balanceUsd: 5, thresholdUsd: 1, below: false, posted: false });
    assert.equal(lowBalanceTexts(service).length, 0);
  });
});
