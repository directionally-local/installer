import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, MODEL, servedRecently, type Service } from "./harness.js";
import { modelById, onUpstream } from "../src/models.js";

// After the harness: app.js loads cloudflare:workers, which the harness's loader resolves.
const { FAILOVER_BUDGET_MS, upstreamTakesPrompt, withoutTooSmallContext } = await import("../src/app.js");

/**
 * ENG-518: a long prompt never spends an upstream's 30 s first-byte timeout on the way to the
 * one that can serve it. Open Relay's DeepSeek window is 393,216 tokens against the model's
 * 1,048,576, so a prompt past it is skipped up front; and a request that has already waited out
 * the failover budget stops starting new hops instead of walking the rest of the chain.
 */

const KEY = "or_test_secret";
/** Open Relay first for everyone on DeepSeek (FIRST), like the Open Relay first-choice split. */
const FIRST = { OPENRELAY_API_KEY: KEY, OPENRELAY_STATUS: "on", OPENRELAY_MODELS: MODEL, OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100" };

let ips = 0;
const ip = () => `10.31.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", OPENAI_API_KEY: "sk-openai-test", LUMINAL_API_KEY: "lum-test", ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  // ENG-385: a share above 10 routes as written only once the upstream has served in the last 24h.
  servedRecently(service, "openrelay");
  return { service, token };
}

const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

function rows(service: Service): Array<Record<string, any>> {
  return db(service).prepare("SELECT model, upstream, status FROM requests ORDER BY id").all() as Array<Record<string, any>>;
}

/** A completion as Luminal answers it. */
const answered = () =>
  Response.json({ id: "x", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } });

describe("ENG-518: an upstream whose window the prompt is past", () => {
  it("takes any prompt for the model's own provider, and only the window it publishes for Open Relay", () => {
    const deepseek = modelById(MODEL)!;
    assert.equal(upstreamTakesPrompt(deepseek, "luminal", 1_048_576), true);
    assert.equal(upstreamTakesPrompt(deepseek, "deepinfra", 1_048_576), true, "DeepInfra lists the model's own window");
    assert.equal(upstreamTakesPrompt(deepseek, "openrelay", 393_216), true);
    assert.equal(upstreamTakesPrompt(deepseek, "openrelay", 393_217), false);
    // Kimi's Open Relay window is smaller still (262,144).
    const kimi = modelById("moonshotai/kimi-k3.1-pro")!;
    assert.equal(upstreamTakesPrompt(kimi, "openrelay", 262_144), true);
    assert.equal(upstreamTakesPrompt(kimi, "openrelay", 300_000), false);
  });

  it("moves the serving choice to the next upstream and drops the skipped one from the backups", () => {
    const deepseek = modelById(MODEL)!;
    const serving = { model: onUpstream(deepseek, "openrelay"), provider: "openrelay" as const, fallback: false, backups: ["deepinfra", "luminal"] as const };
    const small = withoutTooSmallContext(deepseek, { ...serving, backups: [...serving.backups] }, 1_000)!;
    assert.equal(small.provider, "openrelay", "a small prompt keeps the first choice");
    const big = withoutTooSmallContext(deepseek, { ...serving, backups: [...serving.backups] }, 500_000)!;
    assert.equal(big.provider, "deepinfra", "a long prompt goes to the next upstream");
    assert.equal(big.model.upstreamModel, "deepseek-ai/DeepSeek-V4.1-Flash-1017");
    assert.deepEqual(big.backups, ["luminal"], "the skipped upstream is not a backup");
    // Nothing that can take it: the same choice, which answers with its own error.
    const none = withoutTooSmallContext(deepseek, { model: onUpstream(deepseek, "openrelay"), provider: "openrelay", fallback: false }, 500_000)!;
    assert.equal(none.provider, "openrelay");
  });

  it("never sends a prompt past Open Relay's window to it, and serves it on the model's own provider", async () => {
    const { service, token } = await member(FIRST);
    service.setOpenRelay(() => answered());
    service.setLuminal(() => answered());
    // About 400,000 real tokens by the estimate (the body is bytes/4 after the reserving rescale).
    const content = "x".repeat(1_600_000);
    const response = await chat(service, token, { messages: [{ role: "user", content }], max_tokens: 16 });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(service.calls.openrelay.length, 0, "Open Relay is never asked to take a prompt it cannot");
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["luminal", "ok"]]);
  });

  it("still sends a short prompt to Open Relay first", async () => {
    const { service, token } = await member(FIRST);
    service.setOpenRelay(() => answered());
    service.setLuminal(() => answered());
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "ok"]]);
  });
});

describe("ENG-518: the failover budget", () => {
  it("stops starting new hops once the request has waited past the budget", async () => {
    const { service, token } = await member(FIRST);
    // The first hop spends the whole budget before it fails, as a 30 s timeout plus a slow 503 would.
    service.setOpenRelay(() => {
      service.clock.now += FAILOVER_BUDGET_MS + 1_000;
      return Response.json({ error: { type: "api_error" } }, { status: 503 });
    });
    service.setLuminal(() => answered());
    const response = await chat(service, token);
    assert.equal(response.status, 503);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "upstream_timeout");
    assert.equal(body.error.reason, "failover_budget");
    assert.equal(service.calls.luminal.length, 0, "the second hop is never started");
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_error"]]);
  });

  it("still fails over inside the budget", async () => {
    const { service, token } = await member(FIRST);
    service.setOpenRelay(() => {
      service.clock.now += 20_000;
      return Response.json({ error: { type: "api_error" } }, { status: 503 });
    });
    service.setLuminal(() => answered());
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_error"], ["luminal", "ok"]]);
  });
});
