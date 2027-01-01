import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { completion, createService, MODEL, NOW, sse, usage, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { modelById, onUpstream, upstreamsOf } from "../src/models.js";
import { firstChoiceUpstreams, openRouterPayload, providerAllows, providerAllowlist, providerModels, providerSettings, publicUpstreams, registryRoute, routeCallers, routeUsable } from "../src/providers.js";
import { probeRequest, probeTargets } from "../src/probes.js";
import { tierFirstChoiceProviders } from "../src/tiered-speed-routing.js";
import { measureKey } from "../src/provider-store.js";
import { applyOverrides, isRuntimeKey, parseSettingsUpdate, readOverrides, RUNTIME_SETTINGS, validateValue } from "../src/runtime-config.js";

// After the harness, which stubs the cloudflare: modules app.ts imports.
const { routeServing } = await import("../src/app.js");

/**
 * ENG-1223: OpenRouter is a per-person pilot upstream for Standard DeepSeek, GLM 5.3 Flash and
 * Hy4.1 Flash. Only the account numbers in `providerAllowlist.openrouter` reach it; everyone else
 * keeps the normal route, and it is never in a public provider list.
 */

const GLM = "z-ai/glm-5.3-flash";
const HY4 = "tencent/hy4.1-flash";
const WIRE: Record<string, string> = { [MODEL]: "deepseek/deepseek-v4.1-flash-1214", [GLM]: "z-ai/glm-5.3-flash", [HY4]: "tencent/hy4.1-flash" };
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "gh-secret", TOKEN_SIGNING_KEY: "x".repeat(32), LUMINAL_API_KEY: "l" };
/** OpenRouter on, listing the three models, with credit and a weekly budget. */
const ENABLED = {
  OPENROUTER_STATUS: "on",
  OPENROUTER_CREDIT_USD: "100",
  OPENROUTER_WEEKLY_CREDIT_USD: "10",
  OPENROUTER_MODELS: [MODEL, GLM, HY4].join(","),
};
/** OpenRouter on and allowlisted for GitHub id 100 only. */
const ALLOWED = { ...ENABLED, OPENROUTER_ALLOWLIST: "100" };
const spend = { usedUsd: {}, weekUsd: {} };
const gate = { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: spend };
const PIN = { data_collection: "deny", allow_fallbacks: false, zdr: true };

let ips = 0;
const ip = () => `10.19.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", ...BASE_ENV, ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string, model: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], ...body } });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function streamed(cost: number): Response {
  return sse([
    JSON.stringify({ choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }] }),
    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    JSON.stringify({ choices: [], usage: usage(1000, 50, 200, cost) }),
  ], { split: true });
}

describe("OpenRouter pilot: settings", () => {
  it("is paused with no credit, an empty allowlist and the three models listed by default", () => {
    const config = readFreeConfig(BASE_ENV);
    const settings = providerSettings(config, "openrouter");
    assert.equal(settings.status, "paused");
    assert.equal(settings.creditUsd, 0);
    assert.equal(settings.weeklyCreditUsd, 0);
    assert.equal(settings.optIn, false);
    assert.equal(settings.plans, "all");
    assert.deepEqual(settings.models, [MODEL, GLM, HY4]);
    assert.deepEqual(providerAllowlist(config, "openrouter"), []);
    assert.deepEqual(providerModels("openrouter").map((entry) => entry.id), [MODEL, GLM, HY4]);
  });

  it("reads its env names and the allowlist as numeric GitHub ids", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, OPENROUTER_ALLOWLIST: "100, 200" });
    assert.equal(providerSettings(config, "openrouter").status, "on");
    assert.equal(providerSettings(config, "openrouter").creditUsd, 100);
    assert.deepEqual(providerAllowlist(config, "openrouter"), [100, 200]);
  });

  it("is a first-choice upstream of DeepSeek (last) and a backup of GLM and Hy4, with the OpenRouter wire ids", () => {
    const deepseek = modelById(MODEL)!;
    // upstreamsOf = firstChoice, own (Luminal), backups: OpenRouter is the last firstChoice entry.
    assert.equal(deepseek.firstChoice?.at(-1)!.provider, "openrouter");
    assert.equal(deepseek.firstChoice?.at(-1)!.upstreamModel, WIRE[MODEL]);
    assert.equal(deepseek.firstChoice?.at(-1)!.creditPrices, undefined, "cash provider: charged at the reported usage.cost");
    assert.equal((deepseek.backups ?? []).some((entry) => entry.provider === "openrouter"), false);
    assert.ok(upstreamsOf(deepseek).some((entry) => entry.provider === "openrouter"));
    for (const id of [GLM, HY4]) {
      const model = modelById(id)!;
      const backup = (model.backups ?? []).find((entry) => entry.provider === "openrouter");
      assert.ok(backup, id);
      assert.equal(backup!.upstreamModel, WIRE[id]);
      assert.equal(backup!.creditPrices, undefined);
    }
  });
});

describe("OpenRouter pilot: routing", () => {
  it("sends no traffic while paused or with an empty allowlist", async () => {
    for (const vars of [{ ...ENABLED, OPENROUTER_STATUS: "paused" }, { ...ENABLED, OPENROUTER_ALLOWLIST: "" }]) {
      const { service, token } = await member({ DEEPINFRA_API_KEY: "d", DEEPINFRA_STATUS: "on", ...vars });
      for (const id of [MODEL, GLM, HY4]) {
        const response = await chat(service, token, id);
        assert.equal(response.status, 200, id);
        await response.text();
      }
      assert.equal(service.calls.openRouter.length, 0);
    }
  });

  it("serves an allowlisted account on DeepSeek first, with cash charged at usage.cost", async () => {
    const { service, token } = await member(ALLOWED);
    service.setOpenRouter(() => completion(usage(1000, 50, 200, 0.125)));
    const response = await chat(service, token, MODEL);
    assert.equal(response.status, 200, await response.clone().text());
    await response.text();
    assert.equal(service.calls.openRouter.length, 1);
    const sent = service.calls.openRouter[0]!;
    assert.equal(sent.body.model, WIRE[MODEL]);
    assert.deepEqual(sent.body.provider, PIN);
    await service.settle();
    const row = db(service).prepare("SELECT upstream, credit_usd, cost_usd FROM requests WHERE upstream = 'openrouter'").get();
    assert.deepEqual({ ...row }, { upstream: "openrouter", credit_usd: 0.125, cost_usd: 0.125 });
  });

  it("serves an allowlisted account on GLM and Hy4 through OpenRouter when their own upstreams fail", async () => {
    for (const id of [GLM, HY4]) {
      const { service, token } = await member({ ...ALLOWED, DEEPINFRA_API_KEY: "d", DEEPINFRA_STATUS: "on", DEEPINFRA_MODELS: [GLM, HY4].join(",") });
      service.setDeepInfra(() => new Response("unavailable", { status: 503 }));
      service.setOpenRouter(() => completion(usage(1000, 50, 200, 0.05)));
      const response = await chat(service, token, id);
      assert.equal(response.status, 200, id);
      await response.text();
      assert.equal(service.calls.openRouter.length, 1, id);
      assert.equal(service.calls.openRouter[0]!.body.model, WIRE[id]);
      assert.deepEqual(service.calls.openRouter[0]!.body.provider, PIN);
    }
  });

  it("never sends a non-allowlisted account to OpenRouter, even when it is on, listed and credited", async () => {
    const { service, token } = await member({ DEEPINFRA_API_KEY: "d", DEEPINFRA_STATUS: "on", ...ENABLED, OPENROUTER_ALLOWLIST: "200" });
    for (const id of [MODEL, GLM, HY4]) {
      const response = await chat(service, token, id);
      assert.equal(response.status, 200, id);
      await response.text();
    }
    assert.equal(service.calls.openRouter.length, 0);
    const upstreams = (db(service).prepare("SELECT upstream FROM requests ORDER BY id").all() as Array<{ upstream: string }>).map((row) => row.upstream);
    assert.equal(upstreams.includes("openrouter"), false);
  });

  it("keeps OpenRouter out of a non-allowlisted caller's registryRoute for GLM and Hy4, and in an allowlisted caller's", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, DEEPINFRA_API_KEY: "d", DEEPINFRA_STATUS: "on", DEEPINFRA_MODELS: [GLM, HY4].join(",") });
    for (const id of [GLM, HY4]) {
      const model = modelById(id)!;
      // No allowlist on this config: nobody reaches OpenRouter, with or without a personId.
      assert.equal(registryRoute(config, model, spend).upstreams.includes("openrouter"), false, id);
      assert.equal(registryRoute(config, model, spend, 0, undefined, 100).upstreams.includes("openrouter"), false, id);
      assert.equal(registryRoute(config, model, spend, 0, undefined, 200).upstreams.includes("openrouter"), false, id);
    }
    const allowed = readFreeConfig({ ...BASE_ENV, ...ALLOWED, DEEPINFRA_API_KEY: "d", DEEPINFRA_STATUS: "on", DEEPINFRA_MODELS: [GLM, HY4].join(",") });
    for (const id of [GLM, HY4]) {
      const model = modelById(id)!;
      assert.equal(registryRoute(allowed, model, spend, 0, undefined, 100).upstreams.includes("openrouter"), true, id);
      assert.equal(registryRoute(allowed, model, spend, 0, undefined, 200).upstreams.includes("openrouter"), false, id);
    }
  });

  it("is a first-choice candidate for an allowlisted account only", () => {
    const deepseek = modelById(MODEL)!;
    const unlisted = readFreeConfig({ ...BASE_ENV, ...ENABLED });
    assert.equal(firstChoiceUpstreams(unlisted, deepseek, spend, 100).includes("openrouter"), false);
    const listed = readFreeConfig({ ...BASE_ENV, ...ALLOWED });
    assert.equal(firstChoiceUpstreams(listed, deepseek, spend, 100).includes("openrouter"), true);
    assert.equal(firstChoiceUpstreams(listed, deepseek, spend, 200).includes("openrouter"), false);
  });

  it("is never a tiered first choice (allowlistedOnly)", () => {
    assert.equal(tierFirstChoiceProviders(modelById(MODEL)!).some((entry) => entry.provider === "openrouter"), false);
  });

  it("preserves plain, tiered and performance selection and only appends the global last resort", () => {
    const model = modelById(MODEL)!;
    const vars = {
      ...BASE_ENV, ...ENABLED,
      OPENRELAY_API_KEY: "or", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL,
      DEEPINFRA_API_KEY: "di", DEEPINFRA_STATUS: "on", DEEPINFRA_MODELS: MODEL,
    };
    const measurement = { tokensPerSecond: 400, ttftMs: 200, sampleCount: 25, source: "traffic" as const, measuredAt: NOW, windowMs: 2_700_000, successRate24h: 1 };
    const measuredGate = {
      ...gate,
      tiered: { measures: { [measureKey(MODEL, "deepinfra", "luminal")]: measurement }, states: {} },
      performance: { measures: { [measureKey(MODEL, "deepinfra", "luminal")]: measurement }, active: {} },
    };
    for (const mode of [{}, { TIERED_SPEED_ROUTING: "true" }, { PERFORMANCE_ROUTING: "true" }]) {
      const config = readFreeConfig({ ...vars, ...mode });
      const baseline = routeServing(model, measuredGate, config, 100, false, undefined, false, undefined, "paid")!;
      const explicitOn = routeServing(model, measuredGate, { ...config, "providerAllowlistOnly.openrouter": true }, 100, false, undefined, false, undefined, "paid");
      assert.deepEqual(explicitOn, baseline, "explicit true preserves the default route");
      const opened = routeServing(model, measuredGate, { ...config, "providerAllowlistOnly.openrouter": false }, 100, false, undefined, false, undefined, "paid")!;
      assert.notEqual(baseline.provider, "openrouter");
      assert.equal(opened.provider, baseline.provider);
      assert.deepEqual(opened.backups, [...(baseline.backups ?? []), "openrouter"]);
      assert.deepEqual(opened.emergency, [...(baseline.emergency ?? []), "openrouter"]);
      if ("TIERED_SPEED_ROUTING" in mode || "PERFORMANCE_ROUTING" in mode) assert.equal(opened.provider, "deepinfra", "measured ranking is still active");
      const pilot = { ...config, "providerAllowlist.openrouter": [100] };
      const pilotOn = routeServing(model, measuredGate, pilot, 100)!;
      const pilotOff = routeServing(model, measuredGate, { ...pilot, "providerAllowlistOnly.openrouter": false }, 100)!;
      assert.equal(pilotOn.provider, "openrouter");
      assert.deepEqual(pilotOff, pilotOn, "listed callers retain the pilot with either flag");
    }
  });
});

describe("OpenRouter pilot: invisible", () => {
  it("is never in the public provider list, nor named among the models' providers", async () => {
    const { service } = await member(ALLOWED);
    const view = (await (await service.request("GET", "/v1/providers", { ip: ip() })).json()) as { providers: Array<{ id: string; models: Array<{ id: string; providers: Array<{ provider: string; name: string; website: string }> }> }> };
    assert.equal(view.providers.some((provider) => provider.id === "openrouter"), false);
    assert.ok(!JSON.stringify(view).includes("openrouter"));
    const config = readFreeConfig({ ...BASE_ENV, ...ALLOWED });
    for (const id of [MODEL, GLM, HY4]) {
      const model = modelById(id)!;
      assert.equal(publicUpstreams(config, model, spend).includes("openrouter"), false, id);
    }
  });
});

describe("OpenRouter pilot: probes and payload", () => {
  it("probes the three wire models when on, keyed, credited and listing them, and not while paused", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED });
    const targets = probeTargets(config, spend, NOW).filter((entry) => entry.provider.id === "openrouter");
    assert.deepEqual(targets.map((entry) => entry.model.upstreamModel).sort(), Object.values(WIRE).sort());
    for (const target of targets) {
      const request = probeRequest(config, target);
      assert.deepEqual(request.body.provider, PIN);
      assert.equal(request.body.model, target.model.upstreamModel);
    }
    const paused = readFreeConfig({ ...BASE_ENV, ...ENABLED, OPENROUTER_STATUS: "paused" });
    assert.equal(probeTargets(paused, spend, NOW).some((entry) => entry.provider.id === "openrouter"), false);
  });

  it("has no host pin in the payload", () => {
    for (const id of [MODEL, GLM, HY4]) {
      const payload = openRouterPayload({ messages: [{ role: "user", content: "hello" }] }, { model: onUpstream(modelById(id)!, "openrouter"), maxTokens: 20, stream: false });
      assert.deepEqual(payload.provider, PIN);
      assert.equal(payload.model, WIRE[id]);
    }
  });
});

/**
 * ENG-1223: `providerAllowlistOnly.openrouter` (default true) turns the allowlist limit off at
 * runtime so OpenRouter can serve unlisted callers as a last resort; `routeUsable` stops counting
 * OpenRouter for a Fast caller (it never routes there).
 */
describe("OpenRouter allowlist limit: providerAllowlistOnly.openrouter", () => {
  const GLM_MODELS = [GLM, HY4].join(",");
  it("is a runtime flag, default true, with the env name OPENROUTER_ALLOWLIST_ONLY", () => {
    assert.equal(readFreeConfig({ ...BASE_ENV })["providerAllowlistOnly.openrouter"], true);
    assert.equal(readFreeConfig({ ...BASE_ENV, OPENROUTER_ALLOWLIST_ONLY: "false" })["providerAllowlistOnly.openrouter"], false);
    assert.deepEqual(parseSettingsUpdate({ "providerAllowlistOnly.openrouter": false }), { changes: [{ key: "providerAllowlistOnly.openrouter", value: false }] });
    assert.equal(isRuntimeKey("providerAllowlistOnly.openrouter"), true);
    assert.deepEqual(parseSettingsUpdate({ "providerAllowlistOnly.openrouter": "no" }) && Object.keys(parseSettingsUpdate({ "providerAllowlistOnly.openrouter": "no" })), ["error"]);
    assert.equal(validateValue(RUNTIME_SETTINGS["providerAllowlistOnly.openrouter"], "no"), "invalid");
    // Off through a stored admin override, back to env when cleared.
    const on = readFreeConfig({ ...BASE_ENV, ...ENABLED });
    const off = applyOverrides(on, readOverrides([{ key: "override:providerAllowlistOnly.openrouter", value: "false" }]));
    assert.equal(off["providerAllowlistOnly.openrouter"], false);
    assert.equal(off["providerAllowlist.openrouter"].length, 0, "the allowlist list is left as it was");
  });

  it("off: an unlisted account gets OpenRouter only after Luminal, never as a first-choice candidate", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, OPENROUTER_ALLOWLIST_ONLY: "false" });
    const deepseek = modelById(MODEL)!;
    for (const person of [100, 200, undefined]) {
      assert.equal(firstChoiceUpstreams(config, deepseek, spend, person).includes("openrouter"), false);
      const served = routeServing(deepseek, gate, config, person)!;
      assert.equal(served.provider, "luminal");
      assert.deepEqual(served.backups, ["openrouter"]);
    }
    // A Fast caller never gets it, even with the limit off: a Fast route has no OpenRouter.
    const fast = routeServing(deepseek, gate, config, 100, true);
    assert.notEqual(fast?.provider, "openrouter");
    assert.equal((fast?.backups ?? []).includes("openrouter"), false);
    assert.equal(firstChoiceUpstreams(config, deepseek, spend, 100, true).includes("openrouter"), false);
  });

  it("off: GLM and Hy4 keep OpenRouter as their last backup for every caller; on: only for the allowlist", () => {
    for (const id of [GLM, HY4]) {
      const model = modelById(id)!;
      const off = readFreeConfig({ ...BASE_ENV, ...ENABLED, OPENROUTER_ALLOWLIST_ONLY: "false", DEEPINFRA_API_KEY: "d", DEEPINFRA_STATUS: "on", DEEPINFRA_MODELS: GLM_MODELS });
      const routeOff = registryRoute(off, model, spend, 0, undefined, 100);
      assert.deepEqual(routeOff.upstreams, ["deepinfra", "openrouter"], id);
      assert.equal(registryRoute(off, model, spend, 0, undefined, 200).upstreams.includes("openrouter"), true, id);
      // Allowlist 200 set but the limit off: the list no longer gates, so 100 gets it too.
      const listedOff = readFreeConfig({ ...BASE_ENV, ...ENABLED, OPENROUTER_ALLOWLIST_ONLY: "false", OPENROUTER_ALLOWLIST: "200", DEEPINFRA_API_KEY: "d", DEEPINFRA_STATUS: "on", DEEPINFRA_MODELS: GLM_MODELS });
      assert.equal(registryRoute(listedOff, model, spend, 0, undefined, 100).upstreams.includes("openrouter"), true, id);
      // Default: only the listed account gets the backup.
      const on = readFreeConfig({ ...BASE_ENV, ...ALLOWED, DEEPINFRA_API_KEY: "d", DEEPINFRA_STATUS: "on", DEEPINFRA_MODELS: GLM_MODELS });
      assert.equal(registryRoute(on, model, spend, 0, undefined, 100).upstreams.includes("openrouter"), true, id);
      assert.equal(registryRoute(on, model, spend, 0, undefined, 200).upstreams.includes("openrouter"), false, id);
      assert.deepEqual(registryRoute({ ...on, "providerAllowlistOnly.openrouter": true }, model, spend, 0, undefined, 200), registryRoute(on, model, spend, 0, undefined, 200), "explicit true preserves the default");
      assert.deepEqual(registryRoute({ ...on, "providerAllowlistOnly.openrouter": false }, model, spend, 0, undefined, 100), registryRoute(on, model, spend, 0, undefined, 100), "listed caller unchanged with either flag");
    }
  });

  it("off: normal success never uses OpenRouter; failure of every normal upstream reaches it last for all three models", async () => {
    for (const id of [MODEL, GLM, HY4]) {
      for (const fail of [false, true]) {
        const { service, token } = await member({ ...ENABLED, OPENROUTER_ALLOWLIST: "200", OPENROUTER_ALLOWLIST_ONLY: "false", DEEPINFRA_API_KEY: "d", DEEPINFRA_STATUS: "on", FIREWORKS_API_KEY: "f" });
        const attempts: string[] = [];
        const ordinary = (provider: string) => () => {
          attempts.push(provider);
          return fail ? new Response("unavailable", { status: 503 }) : completion(usage(1000, 50, 200, 0.01));
        };
        service.setLuminal(ordinary("luminal"));
        service.setDeepInfra(ordinary("deepinfra"));
        service.setFireworks(ordinary("fireworks"));
        service.setOpenRouter(() => {
          attempts.push("openrouter");
          return completion(usage(1000, 50, 200, 0.125));
        });
        const response = await chat(service, token, id);
        assert.equal(response.status, 200, await response.clone().text());
        await response.text();
        assert.equal(service.calls.openRouter.length, fail ? 1 : 0, `${id}: fail=${fail}`);
        if (fail) {
          assert.equal(attempts.at(-1), "openrouter");
          assert.ok(attempts.includes("deepinfra"));
          if (id === MODEL) assert.ok(attempts.includes("luminal"));
          if (id === HY4) assert.ok(attempts.includes("fireworks"), "the ordinary Hy4 backup is tried before OpenRouter");
          assert.deepEqual(service.calls.openRouter[0]!.body.provider, PIN);
        }
      }
    }
  });

  it("off: when every other upstream is blocked OpenRouter alone can serve each model", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, LUMINAL_API_KEY: "", OPENROUTER_ALLOWLIST_ONLY: "false" });
    for (const id of [MODEL, GLM, HY4]) {
      const model = modelById(id)!;
      const served = routeServing(model, gate, config, 200)!;
      assert.equal(served.provider, "openrouter", id);
      assert.deepEqual(served.backups ?? [], [], id);
      assert.equal(routeServing(model, gate, { ...config, "providerAllowlistOnly.openrouter": true }, 200), undefined, id);
    }
  });

  it("off: providerAllows lets every caller (and the no-caller internal check) through; Fireworks gating is untouched", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, OPENROUTER_ALLOWLIST_ONLY: "false" });
    assert.equal(providerAllows(config, "openrouter", undefined), true);
    assert.equal(providerAllows(config, "openrouter", 100), true);
    // Default (limit on): nobody is allowed without a listed account, and 100 only while listed.
    const on = readFreeConfig({ ...BASE_ENV, ...ALLOWED });
    assert.equal(providerAllows(on, "openrouter", undefined), false);
    assert.equal(providerAllows(on, "openrouter", 100), true);
    assert.equal(providerAllows(on, "openrouter", 200), false);
    // Fast gating (Fireworks) is untouched by the OpenRouter setting.
    assert.equal(providerAllows(on, "fireworks", undefined, true), true);
    assert.equal(providerAllows(config, "fireworks", undefined, true), true);
    assert.equal(providerAllows(config, "fireworks", 100), false);
  });

  it("still never appears in public provider lists", () => {
    const config = readFreeConfig({ ...BASE_ENV, ...ENABLED, OPENROUTER_ALLOWLIST_ONLY: "false" });
    for (const id of [MODEL, GLM, HY4]) assert.equal(publicUpstreams(config, modelById(id)!, spend).includes("openrouter"), false, id);
  });
});

describe("routeUsable: a Fast caller never counts OpenRouter", () => {
  const spendAll = { usedUsd: {}, weekUsd: {}, modelWeekUsd: {} };
  it("counts OpenRouter for the Standard classes only, never for a Fast caller", () => {
    const on = readFreeConfig({ ...BASE_ENV, ...ENABLED, OPENROUTER_ALLOWLIST: "100" });
    const deepseek = modelById(MODEL)!;
    // Allowlisted caller on the Standard route: still usable.
    assert.equal(routeUsable(on, deepseek, "openrouter", spendAll, { personId: 100, fast: false }), true);
    // The same allowlisted account on a Fast plan: never, because routeServing never sends Fast traffic there.
    assert.equal(routeUsable(on, deepseek, "openrouter", spendAll, { personId: 100, fast: true }), false);
    const off = readFreeConfig({ ...BASE_ENV, ...ENABLED, OPENROUTER_ALLOWLIST_ONLY: "false" });
    assert.equal(routeUsable(off, deepseek, "openrouter", spendAll, { personId: 100, fast: false }), true);
    assert.equal(routeUsable(off, deepseek, "openrouter", spendAll, { personId: 100, fast: true }), false);
    // Unlisted Standard caller: not usable while the limit is on (default), usable once it is off.
    assert.equal(routeUsable(on, deepseek, "openrouter", spendAll, { personId: 200, fast: false }), false);
    assert.equal(routeUsable(off, deepseek, "openrouter", spendAll, { personId: 200, fast: false }), true);
    assert.equal(routeUsable(off, deepseek, "openrouter", spendAll, { personId: 200, fast: true }), false);
    // OpenRouter paused or out of credit: not usable whatever the limit says.
    const paused = readFreeConfig({ ...BASE_ENV, ...ENABLED, OPENROUTER_ALLOWLIST_ONLY: "false", OPENROUTER_STATUS: "paused" });
    assert.equal(routeUsable(paused, deepseek, "openrouter", spendAll, { personId: 100, fast: false }), false);
    assert.equal(routeUsable(off, deepseek, "openrouter", { usedUsd: { openrouter: 100 }, weekUsd: {}, modelWeekUsd: {} }, { personId: 100, fast: false }), false);
    for (const id of [GLM, HY4]) {
      const model = modelById(id)!;
      assert.equal(routeUsable(off, model, "openrouter", spendAll, { personId: 100, fast: true }), false, id);
      assert.equal(routeUsable(off, model, "openrouter", spendAll, { personId: 100, fast: false }), true, id);
    }
    // Every Fast caller class the last-upstream guard checks (routeCallers) never reaches it.
    for (const caller of routeCallers(on).filter((entry) => entry.fast)) assert.equal(routeUsable(on, deepseek, "openrouter", spendAll, caller), false);
    for (const caller of routeCallers(off).filter((entry) => entry.fast)) assert.equal(routeUsable(off, deepseek, "openrouter", spendAll, caller), false);
    // The Standard classes still count it while the limit is off.
    for (const caller of routeCallers(off).filter((entry) => !entry.fast)) assert.equal(routeUsable(off, deepseek, "openrouter", spendAll, caller), true);
  });
});

