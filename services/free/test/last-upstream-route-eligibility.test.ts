import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, NOW, SIGNING_KEY, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { readFreeConfig, type FreeConfig } from "../src/config.js";
import { DEEPSEEK_MODEL, ULTRAFAST_MODEL, modelById } from "../src/models.js";
import { routeCallers, routeUsable, type ProviderSpend } from "../src/providers.js";

// ENG-880: the last-upstream guard is route-aware. A provider only a Fast plan or an allowlist can
// reach (Fireworks for Standard DeepSeek) is not a Standard caller's fallback; a genuinely usable
// Standard backup still permits a pause; the guard and the zero-eligible-route diagnostics agree.
const { modelAvailability, runUpstreamSafety } = await import("../src/app.js");

const DEEPSEEK = DEEPSEEK_MODEL;
const HY4 = "tencent/hy4.1-flash";
const KIMI = "moonshotai/kimi-k3.1-pro";
const ULTRA = ULTRAFAST_MODEL;
const SLACK = "https://hooks.slack.com/services/test";
const NO_SPEND: ProviderSpend = { usedUsd: {}, weekUsd: {}, modelWeekUsd: {} };

// Live topology preconditions from ENG-880: Open Relay paused, DeepInfra on, Fireworks on with a
// key, credit and Standard 1214 in its model list, empty allowlist, no OpenRouter key, Luminal out
// of credit. Every Standard route to DeepSeek but DeepInfra is ineligible or unavailable.
const FAST_ONLY_FIREWORKS = {
  OPEN_ADMISSION: "true",
  TOKEN_SIGNING_KEY: SIGNING_KEY,
  GITHUB_CLIENT_ID: "gh-client",
  GITHUB_CLIENT_SECRET: "gh-secret",
  OPENAI_API_KEY: "",
  OPENROUTER_API_KEY: "",
  LUMINAL_API_KEY: "lum-test",
  LUMINAL_CREDIT_USD: "0",
  OPENRELAY_API_KEY: "or-test",
  OPENRELAY_STATUS: "paused",
  OPENRELAY_MODELS: DEEPSEEK,
  DEEPINFRA_API_KEY: "di-test",
  DEEPINFRA_STATUS: "on",
  DEEPINFRA_MODELS: DEEPSEEK,
  FIREWORKS_API_KEY: "fw-test",
  FIREWORKS_STATUS: "on",
  FIREWORKS_CREDIT_USD: "1000",
  FIREWORKS_MODELS: [DEEPSEEK, ULTRA].join(","),
  SLACK_ALERT_WEBHOOK_URL: SLACK,
};

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}
function insertMinutes(service: Service, upstream: string, model: string, requests: number, failures: number): void {
  db(service).prepare("INSERT INTO upstream_failure_minutes (minute, upstream, model, requests, failures) VALUES (?, ?, ?, ?, ?)").run(Math.floor(NOW / 60_000), upstream, model, requests, failures);
}
function override(service: Service, key: string): { value: string } | undefined {
  return db(service).prepare("SELECT value FROM settings WHERE key = ?").get(`override:${key}`) as { value: string } | undefined;
}
function slackCapture(): { posts: string[]; fetcher: (url: string, init?: RequestInit) => Promise<Response> } {
  const posts: string[] = [];
  return {
    posts,
    fetcher: async (_url: string, init?: RequestInit) => {
      posts.push(typeof init?.body === "string" ? init.body : "");
      return new Response("ok");
    },
  };
}
const gate = (spend: ProviderSpend = NO_SPEND) => ({ creditUsedUsd: spend.usedUsd.luminal ?? 0, openaiCreditUsedUsd: spend.usedUsd.openai ?? 0, providerSpend: spend });
const view = (config: FreeConfig, id: string, spend: ProviderSpend = NO_SPEND) => modelAvailability(config, gate(spend)).find((entry) => entry.model === id)!;

describe("ENG-880 auto-pause guard is route-aware", () => {
  it("OR paused + DI 503 burst + funded Fast-only Fireworks: DI is refused as last Standard route", async () => {
    const service = await createService({ ...FAST_ONLY_FIREWORKS });
    insertMinutes(service, "deepinfra", DEEPSEEK, 20, 5);
    const { posts, fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(override(service, "providerStatus.deepinfra"), undefined, "DeepInfra is still on: Standard has no other eligible route");
    assert.equal((await service.directory().takeAutoPauseQueue(NOW)).length, 0, "the queued pause is dropped");
    assert.match(posts.join("\n"), /left deepinfra on \(last upstream for .*DeepSeek/);
  });

  it("still refuses when an allowlist exists: non-allowlisted Standard callers are protected too", async () => {
    const service = await createService({ ...FAST_ONLY_FIREWORKS, FIREWORKS_ALLOWLIST: "501" });
    insertMinutes(service, "deepinfra", DEEPSEEK, 20, 5);
    const { fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(override(service, "providerStatus.deepinfra"), undefined);
  });

  it("positive control: a genuinely usable Standard backup (Luminal) permits the pause", async () => {
    const service = await createService({ ...FAST_ONLY_FIREWORKS, LUMINAL_CREDIT_USD: "100" });
    insertMinutes(service, "deepinfra", DEEPSEEK, 20, 5);
    const { fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const setting = override(service, "providerStatus.deepinfra");
    assert.ok(setting, "DeepInfra is paused: Luminal can still serve Standard DeepSeek");
    assert.equal(JSON.parse(setting!.value), "paused");
  });

  it("provider-wide collateral: pausing DI for DeepSeek is refused when Hy4.1 Flash would go dark", async () => {
    // DeepSeek keeps Luminal, but Hy4's only upstream is DeepInfra (no Fireworks key): the pause
    // would take the other model's last route away.
    const env = { ...FAST_ONLY_FIREWORKS, LUMINAL_CREDIT_USD: "100", FIREWORKS_API_KEY: "", DEEPINFRA_MODELS: [DEEPSEEK, HY4].join(",") };
    const service = await createService(env);
    insertMinutes(service, "deepinfra", DEEPSEEK, 20, 5);
    const { posts, fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(override(service, "providerStatus.deepinfra"), undefined, "Hy4.1 Flash is protected");
    assert.match(posts.join("\n"), /left deepinfra on \(last upstream for .*Hy4.1 Flash/);
  });

  it("pro-only Kimi K3.1 Pro is protected for paid callers", async () => {
    const env = {
      ...FAST_ONLY_FIREWORKS,
      LUMINAL_CREDIT_USD: "100",
      OPENRELAY_STATUS: "on",
      OPENRELAY_MODELS: [DEEPSEEK, KIMI].join(","),
      DEEPINFRA_MODELS: [DEEPSEEK, HY4].join(","),
      FIREWORKS_API_KEY: "",
    };
    const service = await createService(env);
    insertMinutes(service, "openrelay", KIMI, 20, 5);
    const { posts, fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(override(service, "providerStatus.openrelay"), undefined, "Open Relay is Kimi's last upstream for paid callers");
    assert.match(posts.join("\n"), /left openrelay on \(last upstream for .*Kimi K3\.1/);
  });

  it("Ultra Fast is protected as a Fast route: a Fireworks burst leaves Fireworks on", async () => {
    const env = { ...FAST_ONLY_FIREWORKS, FIREWORKS_MODELS: ULTRA };
    const service = await createService(env);
    insertMinutes(service, "fireworks", ULTRA, 20, 5);
    const { posts, fetcher } = slackCapture();
    await runUpstreamSafety(service.env as never, fetcher as never, () => NOW);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(override(service, "providerStatus.fireworks"), undefined);
    assert.match(posts.join("\n"), /left fireworks on \(last upstream for .*Ultra Fast/);
  });
});

describe("ENG-880 route eligibility rules", () => {
  it("Fireworks is Fast/allowlist-only for Standard DeepSeek, ungated as Hy4's backup, and Ultra Fast is Fast/allowlist-only", () => {
    const c = readFreeConfig({ ...FAST_ONLY_FIREWORKS, FIREWORKS_ALLOWLIST: "501", FIREWORKS_MODELS: [DEEPSEEK, ULTRA, HY4].join(",") });
    const deepseek = modelById(DEEPSEEK)!;
    assert.equal(routeUsable(c, deepseek, "fireworks", NO_SPEND, { personId: 9, fast: false }), false);
    assert.equal(routeUsable(c, deepseek, "fireworks", NO_SPEND, { personId: 9, fast: false, plan: "free" }), false);
    assert.equal(routeUsable(c, deepseek, "fireworks", NO_SPEND, { personId: 501, fast: false }), true);
    assert.equal(routeUsable(c, deepseek, "fireworks", NO_SPEND, { personId: 9, fast: true }), true);
    assert.equal(routeUsable(c, modelById(HY4)!, "fireworks", NO_SPEND, { personId: 9, fast: false }), true, "Hy4's Fireworks backup is ungated (ENG-604)");
    const ultra = modelById(ULTRA)!;
    assert.equal(routeUsable(c, ultra, "fireworks", NO_SPEND, { personId: 9, fast: false }), false);
    assert.equal(routeUsable(c, ultra, "fireworks", NO_SPEND, { personId: 9, fast: true }), true);
    assert.equal(routeUsable(c, ultra, "fireworks", NO_SPEND, { personId: 501, fast: false }), true);
    assert.equal(routeUsable(c, ultra, "luminal", NO_SPEND, { personId: 9, fast: true }), false);
    const callers = routeCallers(c);
    assert.equal(callers.length, 4);
    assert.ok(callers.some((caller) => caller.plan === "free" && !caller.fast));
    assert.ok(callers.some((caller) => caller.fast));
    assert.ok(callers.some((caller) => caller.personId === 501));
    assert.equal(routeCallers(readFreeConfig(FAST_ONLY_FIREWORKS)).length, 3);
  });

  it("counts an alternative only when it can really serve: key, status, model list, credit, weekly and model shares", () => {
    const deepseek = modelById(DEEPSEEK)!;
    const fast = { personId: 9, fast: true };
    const base = readFreeConfig(FAST_ONLY_FIREWORKS);
    assert.equal(routeUsable(base, deepseek, "fireworks", NO_SPEND, fast), true);
    assert.equal(routeUsable(readFreeConfig({ ...FAST_ONLY_FIREWORKS, FIREWORKS_API_KEY: "" }), deepseek, "fireworks", NO_SPEND, fast), false, "no key");
    assert.equal(routeUsable(readFreeConfig({ ...FAST_ONLY_FIREWORKS, FIREWORKS_STATUS: "paused" }), deepseek, "fireworks", NO_SPEND, fast), false, "paused");
    assert.equal(routeUsable(readFreeConfig({ ...FAST_ONLY_FIREWORKS, FIREWORKS_MODELS: ULTRA }), deepseek, "fireworks", NO_SPEND, fast), false, "model not listed");
    assert.equal(routeUsable(readFreeConfig({ ...FAST_ONLY_FIREWORKS, FIREWORKS_CREDIT_USD: "10" }), deepseek, "fireworks", { usedUsd: { fireworks: 10 }, weekUsd: {} }, fast), false, "out of credit");
    assert.equal(routeUsable(readFreeConfig({ ...FAST_ONLY_FIREWORKS, FIREWORKS_WEEKLY_CREDIT_USD: "5" }), deepseek, "fireworks", { usedUsd: {}, weekUsd: { fireworks: 5 } }, fast), false, "weekly budget");
    const share = { ...base, "modelWeeklyCredit.fireworks.deepseek-v4.1-flash-1214": 2 } as FreeConfig;
    assert.equal(routeUsable(share, deepseek, "fireworks", { usedUsd: {}, weekUsd: {}, modelWeekUsd: { "fireworks:deepseek/deepseek-v4.1-flash-1214": 2 } }, fast), false, "model weekly share");
  });

  it("pro-only Kimi K3.1 Pro is usable by paid callers only", () => {
    const c = readFreeConfig({ ...FAST_ONLY_FIREWORKS, LUMINAL_CREDIT_USD: "100", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: [DEEPSEEK, KIMI].join(","), DEEPINFRA_MODELS: DEEPSEEK, FIREWORKS_API_KEY: "" });
    const kimi = modelById(KIMI)!;
    assert.equal(routeUsable(c, kimi, "openrelay", NO_SPEND, { personId: 9, fast: false, plan: "free" }), false);
    assert.equal(routeUsable(c, kimi, "openrelay", NO_SPEND, { personId: 9, fast: false }), true);
    assert.equal(routeUsable(c, kimi, "deepinfra", NO_SPEND, { personId: 9, fast: false }), false, "DeepInfra does not list Kimi");
  });

  it("agrees with the zero-eligible-route view for Standard callers", () => {
    const base = FAST_ONLY_FIREWORKS;
    const deepseek = modelById(DEEPSEEK)!;
    const c1 = readFreeConfig(base);
    assert.equal(view(c1, DEEPSEEK).usable, true);
    const standard = routeCallers(c1).filter((caller) => !caller.fast);
    const providers = ["fireworks", "openrelay", "deepinfra", "relace", "inferact", "luminal", "openrouter"];
    assert.ok(standard.every((caller) => providers.some((provider) => routeUsable(c1, deepseek, provider, NO_SPEND, caller))));
    const c2 = { ...c1, "providerStatus.deepinfra": "paused" } as FreeConfig;
    assert.equal(view(c2, DEEPSEEK).usable, false);
    assert.ok(standard.every((caller) => !providers.some((provider) => routeUsable(c2, deepseek, provider, NO_SPEND, caller))));
    assert.match(view(c2, DEEPSEEK).detail, /fireworks: allowlisted\/Fast-only for this route/);
    const c3 = { ...readFreeConfig({ ...base, FIREWORKS_MODELS: [DEEPSEEK, ULTRA, HY4].join(",") }), "providerStatus.deepinfra": "paused" } as FreeConfig;
    assert.equal(view(c3, HY4).usable, true, "Hy4 keeps its ungated Fireworks backup");
    assert.equal(routeUsable(c3, modelById(HY4)!, "fireworks", NO_SPEND, { personId: 9, fast: false }), true);
    assert.equal(view(c1, ULTRA).usable, true);
    const c4 = { ...c1, "providerCredit.fireworks": 0 } as FreeConfig;
    assert.equal(view(c4, ULTRA).usable, false);
    assert.equal(routeUsable(c4, modelById(ULTRA)!, "fireworks", NO_SPEND, { personId: 9, fast: true }), false);
  });

  it("POST /admin/config refuses to pause DeepInfra when Fireworks is Fast-only for Standard DeepSeek", async () => {
    const service = await createService({ ...FAST_ONLY_FIREWORKS, DEEPINFRA_MODELS: DEEPSEEK, GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret", TOKEN_SIGNING_KEY: SIGNING_KEY });
    const admin = await adminCookie(service);
    const refused = await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { "providerStatus.deepinfra": "paused" } });
    assert.equal(refused.status, 409);
    const body = (await refused.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "last_upstream");
    assert.match(body.error.message, /DeepSeek V4\.1 Flash 1214/);
    assert.equal(override(service, "providerStatus.deepinfra"), undefined);
  });
});
