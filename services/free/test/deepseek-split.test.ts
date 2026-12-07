import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { ConfigError, readFreeConfig } from "../src/config.js";
import { modelById } from "../src/models.js";
import { firstChoiceFor, firstChoicePercent, splitBucket, type ProviderId, type ProviderSpend } from "../src/providers.js";
import { applyOverrides, parseSettingsUpdate, readOverrides } from "../src/runtime-config.js";
import { adminCookie } from "./admin-web.js";

/**
 * The sticky per-person split of DeepSeek between Luminal and Open Relay
 * (`firstChoicePercent.openrelay.deepseek-v4.1-flash-1017`): the people whose place in the split
 * (a hash of their id) is under the percent get Open Relay first, everyone else Luminal first,
 * each with the other as its backup. 0 by default: nobody goes to Open Relay first.
 */

// After the harness, which stubs the cloudflare: modules app.ts imports.
const { routeServing } = await import("../src/app.js");

const KEY_NAME = "firstChoicePercent.openrelay.deepseek-v4.1-flash-1017";
// ENG-385: a share above the 10% canary cap routes as written only when forced.
const FORCE_NAME = "percent.force.openrelay.deepseek-v4.1-flash-1017";
const KIMI = "moonshotai/kimi-k3.1-pro";
const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32), LUMINAL_API_KEY: "lum-test" };
/** Open Relay on and DeepSeek listed on it: the split decides who gets it first. */
const ON = { OPENRELAY_API_KEY: "or_test_secret", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: `${MODEL},${KIMI}` };
const NO_SPEND: ProviderSpend = { usedUsd: {}, weekUsd: {} };
const deepseek = modelById(MODEL)!;

// ENG-385: a share above the 10% canary routes as written only when forced, and routing reads
// percent.force through overrides (there is no env name for it).
const configWith = (percent: number | undefined, env: Record<string, string> = {}) => {
  const config = readFreeConfig({ ...BASE_ENV, ...ON, ...(percent !== undefined ? { OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: String(percent) } : {}), ...env });
  return percent !== undefined && percent > 10 ? applyOverrides(config, { [FORCE_NAME]: true }) : config;
};

const route = (config: ReturnType<typeof readFreeConfig>, personId: number | undefined, providerSpend: ProviderSpend = NO_SPEND, model = deepseek, recentlyOk?: readonly ProviderId[]) => {
  const served = routeServing(model, { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend }, config, personId, false, recentlyOk);
  return served ? { provider: served.provider, backups: served.backups ?? [] } : undefined;
};

const ids = (count: number, from = 1) => Array.from({ length: count }, (_, i) => from + i);
/** A person id whose place in the split is under / at or over `percent`. */
const inside = (percent: number) => ids(10_000).find((id) => splitBucket(id, "openrelay", MODEL) < percent)!;
const outside = (percent: number) => ids(10_000).find((id) => splitBucket(id, "openrelay", MODEL) >= percent)!;

describe("DeepSeek split: settings", () => {
  it("defaults to 0, and reads a whole percent 0 to 100 from env", () => {
    assert.equal(readFreeConfig(BASE_ENV)[KEY_NAME], 0);
    assert.equal(firstChoicePercent(readFreeConfig(BASE_ENV), deepseek, "openrelay"), 0);
    assert.equal(configWith(10)[KEY_NAME], 10);
    assert.equal(configWith(100)[KEY_NAME], 100);
    for (const bad of ["-1", "101", "10.5", "ten"]) {
      assert.throws(() => configWith(undefined, { OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: bad }), ConfigError, bad);
    }
  });

  it("takes only whole percents 0 to 100 through /admin/config, and only for known providers and models", () => {
    for (const value of [0, 10, 100]) assert.deepEqual(parseSettingsUpdate({ [KEY_NAME]: value }), { changes: [{ key: KEY_NAME, value }] });
    assert.deepEqual(parseSettingsUpdate({ [KEY_NAME]: null }), { changes: [{ key: KEY_NAME, value: undefined }] });
    for (const value of [-1, 101, 10.5, "10", true, { openrelay: 10 }, [10]]) assert.ok("error" in parseSettingsUpdate({ [KEY_NAME]: value }), JSON.stringify(value));
    // No other provider or model has a split: Kimi's Open Relay first choice stays all or nothing.
    for (const name of ["firstChoicePercent.liquid.deepseek-v4.1-flash-1017", "firstChoicePercent.openrelay.kimi-k3.1-pro", "firstChoicePercent.openrelay.glm-5.3-flash", "firstChoicePercent", "firstChoicePercent.openrelay"]) {
      assert.ok("error" in parseSettingsUpdate({ [name]: 10 }), name);
    }
    const config = applyOverrides(readFreeConfig(BASE_ENV), readOverrides([{ key: `override:${KEY_NAME}`, value: "25" }]));
    assert.equal(config[KEY_NAME], 25);
    // A stored value that no longer validates is ignored.
    assert.deepEqual(readOverrides([{ key: `override:${KEY_NAME}`, value: "250" }]), {});
  });
});

describe("DeepSeek split: routing", () => {
  it("0% (the default): everyone gets Luminal first, with Open Relay as the backup", () => {
    for (const config of [configWith(undefined), configWith(0)]) {
      for (const id of ids(500)) assert.deepEqual(route(config, id), { provider: "luminal", backups: ["openrelay"] });
    }
  });

  it("100%: everyone gets Open Relay first, with Luminal as the backup", () => {
    const config = configWith(100);
    for (const id of ids(500)) assert.deepEqual(route(config, id), { provider: "openrelay", backups: ["luminal"] });
    // Even a caller without an id.
    assert.deepEqual(route(config, undefined), { provider: "openrelay", backups: ["luminal"] });
  });

  it("changes nothing while Open Relay doesn't list DeepSeek or is paused, whatever the percent", () => {
    for (const env of [{ OPENRELAY_MODELS: KIMI }, { OPENRELAY_STATUS: "paused" }, { OPENRELAY_API_KEY: "" }] as Array<Record<string, string>>) {
      const config = configWith(100, env);
      for (const id of ids(50)) assert.deepEqual(route(config, id), { provider: "luminal", backups: [] }, JSON.stringify(env));
    }
  });

  it("is sticky: one person always lands on the same upstream, and raising the share keeps everyone already on Open Relay", () => {
    const ten = configWith(10);
    const twentyFive = configWith(25);
    for (const id of ids(1_000)) {
      const first = route(ten, id)!.provider;
      for (let i = 0; i < 3; i++) assert.equal(route(ten, id)!.provider, first);
      assert.equal(first === "openrelay", splitBucket(id, "openrelay", MODEL) < 10);
      if (first === "openrelay") assert.equal(route(twentyFive, id)!.provider, "openrelay");
    }
    assert.equal(splitBucket(12345, "openrelay", MODEL), splitBucket("12345", "openrelay", MODEL));
  });

  it("sends about the percent of many people to Open Relay first", () => {
    const people = ids(20_000, 1_000_000);
    for (const percent of [1, 10, 25, 50, 90]) {
      const config = configWith(percent);
      const share = people.filter((id) => route(config, id)!.provider === "openrelay").length / people.length;
      assert.ok(Math.abs(share - percent / 100) < 0.015, `${percent}%: ${share}`);
    }
    // Sequential GitHub ids spread evenly too.
    const ten = configWith(10);
    const share = ids(10_000).filter((id) => firstChoiceFor(ten, deepseek, "openrelay", id)).length / 10_000;
    assert.ok(Math.abs(share - 0.1) < 0.015, String(share));
  });

  it("past Open Relay's credit, its week or DeepSeek's share of it, the people on it get Luminal", () => {
    const config = configWith(100, { OPENRELAY_WEEKLY_CREDIT_DEEPSEEK_V4_1_FLASH: "3" });
    const person = inside(100);
    assert.equal(route(config, person)!.provider, "openrelay");
    for (const spend of [
      { usedUsd: { openrelay: 200 }, weekUsd: {} },
      { usedUsd: {}, weekUsd: { openrelay: 25 } },
      { usedUsd: {}, weekUsd: {}, modelWeekUsd: { [`openrelay:${MODEL}`]: 3 } },
    ] as ProviderSpend[]) {
      assert.deepEqual(route(config, person, spend), { provider: "luminal", backups: [] }, JSON.stringify(spend));
    }
  });

  it("with Luminal unable to serve, Open Relay serves everyone, inside the split or not", () => {
    const config = configWith(10, { LUMINAL_API_KEY: "", OPENROUTER_API_KEY: "" });
    assert.deepEqual(route(config, outside(10)), { provider: "openrelay", backups: [] });
    assert.deepEqual(route(config, inside(10)), { provider: "openrelay", backups: [] });
  });

  it("a share above 10 is a canary until Open Relay has served in the last 24h or is forced", () => {
    const unforced = readFreeConfig({ ...BASE_ENV, ...ON, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "25" });
    const canary = ids(10_000).find((id) => {
      const bucket = splitBucket(id, "openrelay", MODEL);
      return bucket >= 10 && bucket < 25;
    })!;
    // 25% is stored as sent, but routes as the 10% canary until Open Relay has served or is forced.
    assert.deepEqual(route(unforced, canary), { provider: "luminal", backups: ["openrelay"] });
    assert.deepEqual(route(unforced, inside(10)), { provider: "openrelay", backups: ["luminal"] });
    assert.deepEqual(route(unforced, canary, NO_SPEND, deepseek, ["openrelay"]), { provider: "openrelay", backups: ["luminal"] });
    assert.deepEqual(route(applyOverrides(unforced, { [FORCE_NAME]: true }), canary), { provider: "openrelay", backups: ["luminal"] });
  });

  it("leaves Kimi alone: Open Relay first, then Liquid, for everyone, at any DeepSeek share", () => {
    const liquid = { LIQUID_INFERENCE_API_KEY: "sk-architect-test-secret", LIQUID_STATUS: "on" };
    const kimi = modelById(KIMI)!;
    for (const percent of [0, 10, 100]) {
      const config = configWith(percent, liquid);
      for (const id of ids(200)) assert.deepEqual(route(config, id, NO_SPEND, kimi), { provider: "openrelay", backups: ["liquid"] });
    }
  });
});

let ips = 0;
const ip = () => `10.14.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

function rows(service: Service): Array<{ upstream: string; status: string; github_id: number }> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT upstream, status, github_id FROM requests ORDER BY id").all() as Array<{ upstream: string; status: string; github_id: number }>;
}

function answer(): Response {
  return Response.json({ id: "x", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage: luminalUsage(100, 10) });
}

describe("DeepSeek split: requests", () => {
  it("sends each person to their upstream every time, Luminal's people to Open Relay on a Luminal failure, and shows the split on /v1/admin/providers", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", ...ON, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "50" });
    // ENG-385: 50% is above the canary cap, so it needs the explicit force.
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { [KEY_NAME]: 50, force: true } })).status, 200);
    service.setOpenRelay(() => answer());
    const onRelay = ids(10_000, 200).find((id) => splitBucket(id, "openrelay", MODEL) < 50)!;
    const onLuminal = ids(10_000, 200).find((id) => splitBucket(id, "openrelay", MODEL) >= 50)!;
    const relayToken = (await service.signIn({ id: onRelay, login: "relay" })).access_token;
    const luminalToken = (await service.signIn({ id: onLuminal, login: "lumi" })).access_token;
    const chat = (token: string) => service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
    for (let i = 0; i < 3; i++) {
      assert.equal((await chat(relayToken)).status, 200);
      assert.equal((await chat(luminalToken)).status, 200);
    }
    const served = rows(service).map((row) => [row.github_id, row.upstream]);
    assert.deepEqual(served, [
      [onRelay, "openrelay"], [onLuminal, "luminal"],
      [onRelay, "openrelay"], [onLuminal, "luminal"],
      [onRelay, "openrelay"], [onLuminal, "luminal"],
    ]);
    // Luminal fails before anything reaches the client: Open Relay serves the same model.
    service.setLuminal(() => Response.json({ error: { type: "api_error" } }, { status: 503 }));
    const response = await chat(luminalToken);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dl-fallback"), null);
    assert.deepEqual(rows(service).slice(-2).map((row) => [row.upstream, row.status]), [["luminal", "upstream_error"], ["openrelay", "ok"]]);

    const view = (await (await service.request("GET", "/v1/admin/providers?days=7", { headers: { cookie: await adminCookie(service) } })).json()) as { providers: Array<{ id: string; models?: Array<Record<string, unknown>> }> };
    const models = view.providers.find((provider) => provider.id === "openrelay")!.models!;
    assert.equal(models.find((model) => model.id === MODEL)!.firstChoicePercent, 50);
    assert.equal("firstChoicePercent" in models.find((model) => model.id === KIMI)!, false);
  });

  it("at the default 0%, with DeepSeek unlisted on Open Relay as today, nothing goes to Open Relay", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", OPENRELAY_API_KEY: "or_test_secret", OPENRELAY_STATUS: "on" });
    for (const id of [301, 302, 303]) {
      const token = (await service.signIn({ id, login: `p${id}` })).access_token;
      assert.equal((await service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } })).status, 200);
    }
    assert.equal(service.calls.openrelay.length, 0);
    // And a Luminal failure goes back to the client as before.
    service.setLuminal(() => Response.json({ error: { type: "api_error" } }, { status: 503 }));
    const token = (await service.signIn({ id: 304, login: "p304" })).access_token;
    assert.equal((await service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } })).status, 503);
    assert.equal(service.calls.openrelay.length, 0);
  });
});
