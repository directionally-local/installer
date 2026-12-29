import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";

// app.ts imports workerd's `cloudflare:workers`; a static import fails under node's loader, so
// the pure helper comes in the way the other tests load app.ts.
const { upstreamCooldownSeconds } = await import("../src/app.js");

/**
 * ENG-618: a 429 from an upstream is remembered per (provider, model), so the next request for
 * that model starts on the next upstream instead of costing another hop on the rate-limited one.
 * Hy4.1 Flash on DeepInfra is the live case: DeepInfra 429s it, Fireworks serves, and Hy4 keeps
 * skipping DeepInfra until the window ends while DeepInfra keeps serving the other models.
 */

const HY4 = "tencent/hy4.1-flash";
const GLM = "z-ai/glm-5.3-flash";
const HY4_WIRE = "tencent/Hy4.1-flash";
const GLM_WIRE = "zai-org/GLM-5.3-Flash";
const DAY = 86_400_000;
const DI_KEY = "di_test_secret";
const FW_KEY = "fw_test_secret";
const KEYS = {
  OPENAI_API_KEY: "sk_test_dummy",
  LUMINAL_API_KEY: "lum-test",
  PAID_PLANS: "true",
  DEEPINFRA_API_KEY: DI_KEY,
  DEEPINFRA_STATUS: "on",
  FIREWORKS_API_KEY: FW_KEY,
};

let ips = 0;
const ip = () => `10.29.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

/** A Plus account (Hy4 and GLM are on every paid plan), sign-in only. */
async function world(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", ...KEYS, ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * DAY, eventAt: 1 });
  assert.equal(await service.account(100).setPlanTier("plus"), true);
  return { service, token };
}

const chat = (service: Service, token: string, model: string) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } });

/** A 429 with the given Retry-After, or none when null. */
const rateLimited = (retryAfter: string | null) => () =>
  new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit" } }), {
    status: 429,
    headers: { "content-type": "application/json", ...(retryAfter !== null ? { "retry-after": retryAfter } : {}) },
  });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function rows(service: Service): Array<{ model: string; upstream: string; status: string }> {
  return db(service).prepare("SELECT model, upstream, status FROM requests ORDER BY id").all() as Array<{ model: string; upstream: string; status: string }>;
}

/** The cooldown rows the Directory holds: "provider" or "provider:model". */
function cooldowns(service: Service): string[] {
  return (db(service).prepare("SELECT key FROM settings WHERE key LIKE 'cooldown:%' ORDER BY key").all() as Array<{ key: string }>).map((row) => row.key.replace("cooldown:", ""));
}

describe("ENG-618: Retry-After, default and cap", () => {
  it("defaults to 60s, takes a usable Retry-After, and caps at 300s", () => {
    assert.equal(upstreamCooldownSeconds(null), 60);
    assert.equal(upstreamCooldownSeconds(""), 60);
    assert.equal(upstreamCooldownSeconds("soon"), 60);
    assert.equal(upstreamCooldownSeconds("0"), 60);
    assert.equal(upstreamCooldownSeconds("-5"), 60);
    assert.equal(upstreamCooldownSeconds("5"), 5);
    assert.equal(upstreamCooldownSeconds("5.2"), 6);
    assert.equal(upstreamCooldownSeconds("120"), 120);
    assert.equal(upstreamCooldownSeconds("9999"), 300);
  });
});

describe("ENG-618: a 429 cools the upstream for that model only", () => {
  it("skips DeepInfra for Hy4 after its 429: Fireworks serves with no second hop", async () => {
    const { service, token } = await world();
    service.setDeepInfra(rateLimited("60"));

    const first = await chat(service, token, HY4);
    assert.equal(first.status, 200);
    assert.equal(service.calls.deepinfra.length, 1);
    assert.equal(service.calls.fireworks.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["deepinfra", "upstream_busy"], ["fireworks", "ok"]]);
    assert.deepEqual(cooldowns(service), [`deepinfra:${HY4}`]);

    const second = await chat(service, token, HY4);
    assert.equal(second.status, 200);
    assert.equal(service.calls.deepinfra.length, 1, "DeepInfra is not tried while cooled");
    assert.equal(service.calls.fireworks.length, 2);
    assert.deepEqual(rows(service).slice(2).map((row) => [row.upstream, row.status]), [["fireworks", "ok"]]);
  });

  it("leaves DeepInfra serving its other models", async () => {
    const { service, token } = await world();
    service.setDeepInfra((body) => (body.model === HY4_WIRE ? rateLimited("60")() : completion(luminalUsage(100, 10))));
    assert.equal((await chat(service, token, HY4)).status, 200);
    assert.deepEqual(cooldowns(service), [`deepinfra:${HY4}`], "no provider-wide wait");

    const glm = await chat(service, token, GLM);
    assert.equal(glm.status, 200);
    assert.equal(service.calls.deepinfra.length, 2, "GLM still tries DeepInfra first");
    assert.equal(service.calls.deepinfra[1]!.body.model, GLM_WIRE);
    assert.deepEqual({ ...rows(service).at(-1) }, { model: GLM, upstream: "deepinfra", status: "ok" });
  });

  it("tries DeepInfra first again once the window ends", async () => {
    const { service, token } = await world();
    service.setDeepInfra((body) => (body.model === HY4_WIRE && service.calls.deepinfra.length === 1 ? rateLimited("60")() : completion(luminalUsage(100, 10))));

    assert.equal((await chat(service, token, HY4)).status, 200);
    assert.equal((await chat(service, token, HY4)).status, 200);
    assert.equal(service.calls.deepinfra.length, 1, "still cooled");

    service.clock.now += 61_000;
    assert.equal((await chat(service, token, HY4)).status, 200);
    assert.equal(service.calls.deepinfra.length, 2, "the wait is over: DeepInfra is tried first again");
    assert.deepEqual({ ...rows(service).at(-1) }, { model: HY4, upstream: "deepinfra", status: "ok" });
  });

  it("a Retry-After of 2s ends the wait at 2s, not at the 60s default", async () => {
    const { service, token } = await world();
    service.setDeepInfra((body) => (body.model === HY4_WIRE && service.calls.deepinfra.length === 1 ? rateLimited("2")() : completion(luminalUsage(100, 10))));
    assert.equal((await chat(service, token, HY4)).status, 200);
    service.clock.now += 3_000;
    assert.equal((await chat(service, token, HY4)).status, 200);
    assert.equal(service.calls.deepinfra.length, 2);
  });

  it("still serves from a cooled upstream when it is the model's only one", async () => {
    // No Fireworks key (no Hy4 backup) and no Luminal key (no DeepSeek fallback): Hy4 has one upstream.
    const { service, token } = await world({ FIREWORKS_API_KEY: "", LUMINAL_API_KEY: "" });
    let limit = true;
    service.setDeepInfra(() => (limit ? rateLimited("60")() : completion(luminalUsage(100, 10))));
    assert.equal((await chat(service, token, HY4)).status, 503);
    assert.deepEqual(cooldowns(service), [`deepinfra:${HY4}`]);

    limit = false;
    const served = await chat(service, token, HY4);
    assert.equal(served.status, 200, "a cooled upstream with no other is still tried, never refused");
    assert.equal(service.calls.deepinfra.length, 2);
  });

  it("a failed cooldown write never fails the request", async () => {
    const { service, token } = await world();
    const directory = service.directory();
    directory.coolDownProvider = async () => {
      throw new Error("storage down");
    };
    service.setDeepInfra(rateLimited("60"));
    const response = await chat(service, token, HY4);
    assert.equal(response.status, 200);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["deepinfra", "upstream_busy"], ["fireworks", "ok"]]);
  });
});

describe("ENG-618: the OpenRouter branch remembers its 429 too", () => {
  it("cools openrouter for the model, and still serves when it has no other upstream", async () => {
    const service = await createService({
      OPEN_ADMISSION: "true",
      OPENROUTER_API_KEY: "or-key",
      OPENROUTER_DATA_COLLECTION: "allow",
      LUMINAL_API_KEY: "",
      PRIMARY_UPSTREAM: "openrouter",
    });
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    service.setOpenRouter(rateLimited("30"));
    const first = await chat(service, token, MODEL);
    assert.equal(first.status, 503);
    assert.deepEqual(cooldowns(service), [`openrouter:${MODEL}`]);

    const second = await chat(service, token, MODEL);
    assert.equal(second.status, 503);
    assert.equal(service.calls.openRouter.length, 2, "openrouter is the only upstream: it still serves");
  });
});
