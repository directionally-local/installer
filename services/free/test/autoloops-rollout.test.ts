import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, NOW, servedRecently, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById } from "../src/models.js";
import { firstChoiceFor, firstChoiceServing, firstChoiceUpstreams, providerAllows } from "../src/providers.js";
import { measureKey } from "../src/provider-store.js";
import { SPEED_TIERS, tierStateKey, type TieredRoutingView } from "../src/tiered-speed-routing.js";
import { adminCookie } from "./admin-web.js";

// The harness installs cloudflare: stubs before app.ts is loaded.
const { routeServing, withoutCooledDown } = await import("../src/app.js");
const BASE_ENV = {
  OPENROUTER_API_KEY: "sk_test_dummy",
  GITHUB_CLIENT_ID: "test_client",
  GITHUB_CLIENT_SECRET: "test_secret",
  TOKEN_SIGNING_KEY: "x".repeat(32),
  LUMINAL_API_KEY: "sk_test_dummy",
};
const ENABLED = {
  AUTOLOOPS_API_KEY: "sk_test_dummy",
  AUTOLOOPS_STATUS: "on",
  AUTOLOOPS_MODELS: MODEL,
  AUTOLOOPS_CREDIT_USD: "1000",
  AUTOLOOPS_WEEKLY_CREDIT_USD: "1000",
  AUTOLOOPS_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
  AUTOLOOPS_ALLOWLIST: "200",
};
const spend = { usedUsd: {}, weekUsd: {} };
const model = modelById(MODEL)!;

async function member(vars: Record<string, string> = {}) {
  const service = await createService({ ...ENABLED, LUMINAL_API_KEY: "sk_test_dummy", OPEN_ADMISSION: "true", ...vars });
  const admin = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "outsider" })).access_token;
  return { service, token, admin };
}

const chat = (service: Service, token: string, content = "hello") => service.request("POST", "/v1/chat/completions", {
  token, body: { model: MODEL, messages: [{ role: "user", content }] },
});
const rateLimited = () => new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit" } }), {
  status: 429, headers: { "content-type": "application/json", "retry-after": "1" },
});

describe("Autoloops: rollout eligibility gate", () => {
  it("gates ready upstreams and share helpers, including 100% shares, Fast and unknown callers", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED });
    for (const personId of [100, 200, undefined]) for (const fast of [false, true]) {
      const allowed = personId === 200;
      assert.equal(providerAllows(config, "autoloops", personId, fast), allowed);
      assert.equal(firstChoiceFor(config, model, "autoloops", personId, fast), allowed);
      assert.equal(firstChoiceServing(config, model, "autoloops", personId, fast, ["autoloops"]), allowed);
      assert.equal(firstChoiceUpstreams(config, model, spend, personId, fast).includes("autoloops"), allowed);
    }
    config["providerAllowlist.autoloops"] = [];
    for (const personId of [100, 200, undefined]) {
      assert.equal(providerAllows(config, "autoloops", personId), true);
      assert.equal(firstChoiceFor(config, model, "autoloops", personId), true);
      assert.equal(firstChoiceServing(config, model, "autoloops", personId, false, ["autoloops"]), true);
      assert.ok(firstChoiceUpstreams(config, model, spend, personId).includes("autoloops"));
    }
    // Fireworks remains closed-empty, with its existing Fast-plan exception.
    config["providerAllowlist.fireworks"] = [];
    assert.equal(providerAllows(config, "fireworks", 100), false);
    assert.equal(providerAllows(config, "fireworks", undefined), false);
    assert.equal(providerAllows(config, "fireworks", 100, true), true);
    config["providerAllowlist.fireworks"] = [200];
    assert.equal(providerAllows(config, "fireworks", 200), true);
    assert.equal(providerAllows(config, "fireworks", 100), false);
  });

  it("filters every tier before ranking, backups, emergency, stored incumbent and affinity", () => {
    for (const tier of SPEED_TIERS) for (const tps of [500, 10, undefined]) {
      const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, TIERED_SPEED_ROUTING: "true" });
      config[`tierPriority.${tier}`] = ["autoloops"];
      const tiered: TieredRoutingView = {
        measures: tps === undefined ? {} : { [measureKey(MODEL, "autoloops", model.provider)]: {
          tokensPerSecond: tps, ttftMs: 200, sampleCount: 3, source: "probes", measuredAt: NOW, windowMs: 180_000,
        } },
        states: { [tierStateKey(MODEL, tier, "autoloops")]: { below: tps === undefined || tps < 300, streak: 2 } },
        orders: { [MODEL + "|" + tier]: { firstChoice: "autoloops", backups: ["autoloops"] } },
      };
      const gate = { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: spend, tiered };
      for (const personId of [100, undefined]) for (const team of [false, true]) {
        const route = routeServing(model, gate, config, personId, false, ["autoloops"], team, undefined, tier, "autoloops");
        assert.ok(route);
        assert.equal(route.provider, "luminal");
        assert.equal(route.backups?.includes("autoloops") ?? false, false);
        assert.equal(route.emergency?.includes("autoloops") ?? false, false);
        assert.equal(withoutCooledDown(model, route, ["luminal"])?.provider, "luminal");
      }
      // No usual route: emergency / last-upstream recovery cannot admit an outsider either.
      const exhausted = { ...gate, creditUsedUsd: config.luminalCreditUsd };
      assert.equal(routeServing(model, exhausted, config, 100, false, ["autoloops"], false, undefined, tier, "autoloops"), undefined);
      assert.equal(routeServing(model, exhausted, config, 200, false, ["autoloops"], false, undefined, tier)?.provider, "autoloops");
      config["providerAllowlist.autoloops"] = [];
      assert.equal(routeServing(model, exhausted, config, 100, false, ["autoloops"], false, undefined, tier)?.provider, "autoloops");
    }
  });

  it("denies outsiders in split and performance routing, even as a last resort", () => {
    for (const performance of ["false", "true"]) {
      const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, PERFORMANCE_ROUTING: performance });
      const gate = { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: spend };
      const route = routeServing(model, gate, config, 100, false, ["autoloops"]);
      assert.equal(route?.provider, "luminal");
      assert.equal(route?.backups?.includes("autoloops") ?? false, false);
      assert.equal(routeServing(model, { ...gate, creditUsedUsd: config.luminalCreditUsd }, config, 100, false, ["autoloops"]), undefined);
    }
  });

  it("denies an outsider despite probes, tier priority, a 100% share and upstream failures", async () => {
    for (const tiered of ["false", "true"]) {
      const { service, token, admin } = await member({ TIERED_SPEED_ROUTING: tiered,
        OPENRELAY_API_KEY: "sk_test_dummy", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL,
        OPENRELAY_CREDIT_USD: "1000", OPENRELAY_WEEKLY_CREDIT_USD: "1000", OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
      });
      assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { "tierPriority.free": ["autoloops", "openrelay"] } })).status, 200);
      service.directory();
      const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
      const insert = db.prepare("INSERT INTO provider_probes (at, provider, model, ok, ttft_ms, tokens_per_second, completion_tokens, cost_usd, error) VALUES (?, ?, ?, 1, 200, ?, 50, 0, NULL)");
      for (const provider of ["autoloops", "openrelay"]) for (let i = 0; i < 3; i++) {
        insert.run(service.clock.now - i * 60_000, provider, MODEL, provider === "autoloops" ? 500 : 150);
      }
      servedRecently(service, "autoloops");
      servedRecently(service, "openrelay");
      service.clock.now += 61_000;
      service.setOpenRelay(() => rateLimited());
      service.setLuminal(() => rateLimited());
      const response = await chat(service, token);
      assert.equal(response.status, 503);
      assert.ok(service.calls.openrelay.length > 0);
      assert.ok(service.calls.luminal.length > 0);
      assert.equal(service.calls.autoloops.length, 0);
    }
  });

  it("clearing the saved config list explicitly enables an outsider", async () => {
    const { service, token, admin } = await member();
    servedRecently(service, "autoloops");
    assert.equal((await chat(service, token)).status, 200);
    assert.equal(service.calls.autoloops.length, 0);
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: admin }, body: { "providerAllowlist.autoloops": [] } })).status, 200);
    service.clock.now += 3_000;
    assert.equal((await chat(service, token, "after explicitly opening rollout")).status, 200);
    assert.equal(service.calls.autoloops.length, 1);
  });
});
