import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { ConfigError, readFreeConfig } from "../src/config.js";
import { modelById } from "../src/models.js";
import { luminalShortPromptFor, luminalShortPromptPercent, splitBucket, type ProviderId, type ProviderSpend } from "../src/providers.js";
import { applyOverrides, parseSettingsUpdate, readOverrides } from "../src/runtime-config.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-709: the sticky share of short-prompt DeepSeek requests served by Luminal first
 * (`luminalShortPromptPercent.deepseek-v4.1-flash-1214`), while long prompts keep the normal
 * first-choice routing (Open Relay first when its share is set).
 */

// After the harness, which stubs the cloudflare: modules app.ts imports.
const { routeServing } = await import("../src/app.js");

const KEY_NAME = "luminalShortPromptPercent.deepseek-v4.1-flash-1214";
const OPENRELAY_KEY = "firstChoicePercent.openrelay.deepseek-v4.1-flash-1214";
const FORCE_NAME = "percent.force.openrelay.deepseek-v4.1-flash-1214";
const KIMI = "moonshotai/kimi-k3.1-pro";
const BASE_ENV = { OPENROUTER_API_KEY: "sk_test_dummy", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32), LUMINAL_API_KEY: "sk_test_dummy" };
/** Open Relay on and DeepSeek listed on it: the split decides who gets it first. */
const ON = { OPENRELAY_API_KEY: "sk_test_dummy", OPENRELAY_STATUS: "on", OPENRELAY_MODELS: `${MODEL},${KIMI}` };
const NO_SPEND: ProviderSpend = { usedUsd: {}, weekUsd: {} };
const deepseek = modelById(MODEL)!;

// Open Relay first-choice at 100% (forced above the canary cap), with the ENG-709 share set.
const configWith = (percent: number | undefined, env: Record<string, string> = {}) => {
  const config = readFreeConfig({
    ...BASE_ENV,
    ...ON,
    OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
    ...(percent !== undefined ? { LUMINAL_SHORT_PROMPT_PERCENT_DEEPSEEK_V4_1_FLASH: String(percent) } : {}),
    ...env,
  });
  return applyOverrides(config, { [FORCE_NAME]: true });
};

const route = (
  config: ReturnType<typeof readFreeConfig>,
  personId: number | undefined,
  promptTokens?: number,
  options: { fast?: boolean; providerSpend?: ProviderSpend; recentlyOk?: readonly ProviderId[] } = {},
) => {
  const served = routeServing(
    deepseek,
    { creditUsedUsd: 0, openaiCreditUsedUsd: 0, providerSpend: options.providerSpend ?? NO_SPEND },
    config,
    personId,
    options.fast ?? false,
    options.recentlyOk,
    false,
    promptTokens,
  );
  return served ? { provider: served.provider, backups: served.backups ?? [] } : undefined;
};

const ids = (count: number, from = 1) => Array.from({ length: count }, (_, i) => from + i);
/** A person id whose place in the Luminal split is under / at or over `percent`. */
const lumiInside = (percent: number) => ids(10_000).find((id) => splitBucket(id, "luminal", MODEL) < percent)!;
const lumiOutside = (percent: number) => ids(10_000).find((id) => splitBucket(id, "luminal", MODEL) >= percent)!;

describe("Luminal short-prompt share: settings", () => {
  it("defaults to 0, and reads a whole percent 0 to 100 from env", () => {
    assert.equal(readFreeConfig(BASE_ENV)[KEY_NAME], 0);
    assert.equal(luminalShortPromptPercent(readFreeConfig(BASE_ENV), deepseek), 0);
    assert.equal(luminalShortPromptFor(readFreeConfig(BASE_ENV), deepseek, 1, 20_000), false);
    for (const percent of [0, 10, 25, 100]) {
      const config = readFreeConfig({ ...BASE_ENV, LUMINAL_SHORT_PROMPT_PERCENT_DEEPSEEK_V4_1_FLASH: String(percent) });
      assert.equal(config[KEY_NAME], percent);
      assert.equal(luminalShortPromptPercent(config, deepseek), percent);
    }
    for (const bad of ["-1", "101", "10.5", "ten"]) {
      assert.throws(() => readFreeConfig({ ...BASE_ENV, LUMINAL_SHORT_PROMPT_PERCENT_DEEPSEEK_V4_1_FLASH: bad }), ConfigError, bad);
    }
  });

  it("takes only whole percents 0 to 100 through /admin/config, and only for DeepSeek", () => {
    for (const value of [0, 10, 25, 100]) assert.deepEqual(parseSettingsUpdate({ [KEY_NAME]: value }), { changes: [{ key: KEY_NAME, value }] });
    assert.deepEqual(parseSettingsUpdate({ [KEY_NAME]: null }), { changes: [{ key: KEY_NAME, value: undefined }] });
    for (const value of [-1, 101, 10.5, "10", true, { luminal: 10 }, [10]]) assert.ok("error" in parseSettingsUpdate({ [KEY_NAME]: value }), JSON.stringify(value));
    for (const name of [
      "luminalShortPromptPercent.openrelay.deepseek-v4.1-flash-1214",
      "luminalShortPromptPercent.deepseek-v4.1-flash-1214.extra",
      "luminalShortPromptPercent",
      "luminalShortPromptPercent.luminal.deepseek-v4.1-flash-1214",
    ]) {
      assert.ok("error" in parseSettingsUpdate({ [name]: 10 }), name);
    }
    const config = applyOverrides(readFreeConfig(BASE_ENV), readOverrides([{ key: `override:${KEY_NAME}`, value: "25" }]));
    assert.equal(config[KEY_NAME], 25);
    // A stored value that no longer validates is ignored.
    assert.deepEqual(readOverrides([{ key: `override:${KEY_NAME}`, value: "250" }]), {});
  });
});

describe("Luminal short-prompt share: routing", () => {
  it("short prompts: people in Luminal's share get Luminal first, the rest Open Relay first", () => {
    const config = configWith(25);
    assert.deepEqual(route(config, lumiInside(25), 20_000), { provider: "luminal", backups: ["openrelay"] });
    assert.deepEqual(route(config, lumiOutside(25), 20_000), { provider: "openrelay", backups: ["luminal"] });
  });

  it("long prompts keep the normal routing: the cutoff is exclusive", () => {
    const config = configWith(25);
    const inside = lumiInside(25);
    for (const promptTokens of [50_000, 200_000]) {
      assert.deepEqual(route(config, inside, promptTokens), { provider: "openrelay", backups: ["luminal"] }, String(promptTokens));
    }
  });

  it("a caller without a prompt size is unchanged", () => {
    const config = configWith(25);
    const inside = lumiInside(25);
    assert.deepEqual(route(config, inside), { provider: "openrelay", backups: ["luminal"] });
    assert.deepEqual(route(config, inside, undefined), { provider: "openrelay", backups: ["luminal"] });
  });

  it("at the default 0%, short prompts keep the normal routing", () => {
    const config = configWith(undefined);
    assert.deepEqual(route(config, lumiInside(25), 20_000), { provider: "openrelay", backups: ["luminal"] });
  });

  it("is sticky: one person always lands on the same upstream, and raising the share keeps everyone already on Luminal", () => {
    const twentyFive = configWith(25);
    const fifty = configWith(50);
    for (const id of ids(1_000)) {
      const first = route(twentyFive, id, 20_000)!.provider;
      for (let i = 0; i < 3; i++) assert.equal(route(twentyFive, id, 20_000)!.provider, first);
      assert.equal(first === "luminal", splitBucket(id, "luminal", MODEL) < 25);
      if (first === "luminal") assert.equal(route(fifty, id, 20_000)!.provider, "luminal");
    }
    assert.equal(splitBucket(12345, "luminal", MODEL), splitBucket("12345", "luminal", MODEL));
  });

  it("sends about the percent of many people to Luminal first on short prompts", () => {
    const people = ids(20_000, 1_000_000);
    const config = configWith(25);
    const share = people.filter((id) => route(config, id, 20_000)!.provider === "luminal").length / people.length;
    assert.ok(Math.abs(share - 0.25) < 0.015, String(share));
  });

  it("when Open Relay is paused or doesn't list DeepSeek, short prompts fall to Luminal as before", () => {
    for (const env of [{ OPENRELAY_MODELS: KIMI }, { OPENRELAY_STATUS: "paused" }, { OPENRELAY_API_KEY: "" }] as Array<Record<string, string>>) {
      const config = configWith(25, env);
      assert.deepEqual(route(config, lumiOutside(25), 20_000), { provider: "luminal", backups: [] }, JSON.stringify(env));
      assert.deepEqual(route(config, lumiInside(25), 20_000), { provider: "luminal", backups: [] }, JSON.stringify(env));
    }
  });

  it("with Luminal unable to serve, a short prompt in its share goes to Open Relay", () => {
    const config = configWith(25, { LUMINAL_API_KEY: "", OPENROUTER_API_KEY: "" });
    assert.deepEqual(route(config, lumiInside(25), 20_000), { provider: "openrelay", backups: [] });
  });

  it("does not apply to Fast plans: fast=true gives the same result with and without promptTokens", () => {
    const config = configWith(25);
    for (const id of [lumiInside(25), lumiOutside(25)]) {
      const without = route(config, id, undefined, { fast: true });
      const withShort = route(config, id, 20_000, { fast: true });
      assert.deepEqual(withShort, without);
      assert.deepEqual(withShort, { provider: "openrelay", backups: ["luminal"] });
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

describe("Luminal short-prompt share: requests", () => {
  it("serves a short prompt from Luminal's share by Luminal, a long prompt by Open Relay, and a short prompt outside the share by Open Relay", async () => {
    const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk_test_dummy", LUMINAL_API_KEY: "sk_test_dummy", ...ON });
    assert.equal((await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body: { [OPENRELAY_KEY]: 100, force: true, [KEY_NAME]: 25 } })).status, 200);
    service.setOpenRelay(() => answer());
    const inside = ids(10_000, 200).find((id) => splitBucket(id, "luminal", MODEL) < 25)!;
    const outside = ids(10_000, 200).find((id) => splitBucket(id, "luminal", MODEL) >= 25)!;
    const insideToken = (await service.signIn({ id: inside, login: "lumiIn" })).access_token;
    const outsideToken = (await service.signIn({ id: outside, login: "lumiOut" })).access_token;
    const chat = (token: string, content: string) => service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content }] } });
    assert.equal((await chat(insideToken, "hello")).status, 200);
    assert.equal((await chat(insideToken, "x".repeat(220_000))).status, 200);
    assert.equal((await chat(outsideToken, "hello")).status, 200);
    assert.deepEqual(rows(service).map((row) => [row.github_id, row.upstream]), [
      [inside, "luminal"],
      [inside, "openrelay"],
      [outside, "openrelay"],
    ]);
  });
});
