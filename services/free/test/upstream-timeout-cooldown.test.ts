import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createService, luminalUsage, MODEL, servedRecently, sse, type Service } from "./harness.js";

/**
 * ENG-1031: a first-byte timeout counts toward a per-(provider, model) streak; only
 * TIMEOUT_COOLDOWN_STREAK (2) timeouts within TIMEOUT_STREAK_WINDOW_MS (120 s) cool the upstream
 * down for TIMEOUT_UPSTREAM_COOLDOWN_S (30 s). One timeout is weak evidence (a cold, very long
 * prompt looks the same as a stall), so it must not bench a warm primary for every request.
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
const KEY = "or_test_secret";
/** Open Relay first for DeepSeek, on for DeepSeek and Kimi, and quick to time out. */
const FIRST = {
  OPENRELAY_API_KEY: KEY,
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: `${MODEL},${KIMI}`,
  OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
  OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
  OPENRELAY_NON_STREAM_TIMEOUT_SECONDS: "0.05",
};

let ips = 0;
const ip = () => `10.41.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ OPEN_ADMISSION: "true", LUMINAL_API_KEY: "lum_test_dummy", ...FIRST, ...vars });
  const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
  // ENG-385: a share above 10 routes as written only once the upstream has served in the last 24h.
  servedRecently(service, "openrelay");
  return { service, token };
}

/** Consume the body so a streaming response settles before the test inspects rows. */
async function drain(response: Response): Promise<Response> {
  const text = await response.text();
  return new Response(text, { status: response.status, headers: response.headers });
}

const chat = async (service: Service, token: string, model: string = MODEL) =>
  drain(await service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }], stream: true } }));

/** A non-stream request (no stream field). */
const chatNonStream = async (service: Service, token: string, model: string = MODEL) =>
  drain(await service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model, messages: [{ role: "user", content: "hello" }] } }));

/** A streaming completion as Luminal answers it. */
const answered = () =>
  sse([
    JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }),
    JSON.stringify({ choices: [], usage: luminalUsage(100, 10) }),
  ]);

/** A non-stream completion as Luminal answers it. */
const answeredJson = () =>
  Response.json({ id: "x", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage: luminalUsage(100, 10) });

/** A fetcher that never sends a first byte. */
const stalled = () => new Promise<Response>(() => undefined);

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

/** The upstream accounting columns of the request rows, in id order. */
function accounting(service: Service): Array<{ upstream: string; status: string; upstream_error: number; upstream_outcome: string | null; charged_tokens: number; cost_usd: number; credit_usd: number }> {
  return (db(service)
    .prepare("SELECT upstream, status, upstream_error, upstream_outcome, charged_tokens, cost_usd, credit_usd FROM requests ORDER BY id")
    .all() as Array<{ upstream: string; status: string; upstream_error: number; upstream_outcome: string | null; charged_tokens: number; cost_usd: number; credit_usd: number }>).map((row) => ({ ...row }));
}

describe("ENG-1031: first-byte timeouts cool an upstream only after a streak", () => {
  it("a single timeout does not write a cooldown row and does not bench the upstream", async () => {
    const { service, token } = await member();
    service.setOpenRelay(stalled);
    service.setLuminal(answered);

    const first = await chat(service, token);
    assert.equal(first.status, 200);
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_timeout"], ["luminal", "ok"]]);
    assert.deepEqual(cooldowns(service), [], "one timeout is not enough to cool the upstream");

    const breakdown = await service.directory().upstreamFailureBreakdown(service.clock.now);
    assert.deepEqual(breakdown, [{ upstream: "openrelay", model: MODEL, timeouts: 1, providerFailures: 0 }]);
    const attempts = db(service).prepare("SELECT upstream, SUM(requests) AS requests, SUM(failures) AS failures FROM upstream_failure_minutes GROUP BY upstream ORDER BY upstream").all();
    assert.deepEqual(attempts.map((row) => ({ ...row })), [
      { upstream: "luminal", requests: 1, failures: 0 },
      { upstream: "openrelay", requests: 1, failures: 1 },
    ], "failed attempt and successful fallback each count once; safety still includes the timeout");

    const second = await chat(service, token);
    assert.equal(second.status, 200);
    assert.equal(service.calls.openrelay.length, 2, "Open Relay is tried first again");
    assert.equal(service.calls.luminal.length, 2);
    assert.deepEqual(rows(service).slice(2).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_timeout"], ["luminal", "ok"]]);
  });

  it("two timeouts on the same (provider, model) within the window cool it for 30s", async () => {
    const { service, token } = await member();
    let stall = true;
    service.setOpenRelay(() => (stall ? stalled() : answered()));
    service.setLuminal(answered);

    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(cooldowns(service), []);
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(cooldowns(service), [`openrelay:${MODEL}`], "the second timeout cools it");

    assert.equal((await chat(service, token)).status, 200);
    assert.equal(service.calls.openrelay.length, 2, "still cooled");
    assert.equal(service.calls.luminal.length, 3);

    stall = false;
    service.clock.now += 31_000;
    assert.equal((await chat(service, token)).status, 200);
    assert.equal(service.calls.openrelay.length, 3, "the wait is over: Open Relay is tried first again");
    assert.deepEqual({ ...rows(service).at(-1) }, { model: MODEL, upstream: "openrelay", status: "ok" });
  });

  it("two timeouts further apart than the streak window do not cool", async () => {
    const { service, token } = await member();
    service.setOpenRelay(stalled);
    service.setLuminal(answered);

    assert.equal((await chat(service, token)).status, 200);
    service.clock.now += 121_000;
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(cooldowns(service), [], "the streak expired before the second timeout");
  });

  it("a successful serve clears the timeout streak", async () => {
    const { service, token } = await member();
    let stall = true;
    service.setOpenRelay(() => (stall ? stalled() : answered()));
    service.setLuminal(answered);

    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(cooldowns(service), [], "one timeout is not enough to cool the upstream");

    service.clock.now += 30_000;
    stall = false;
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual({ ...rows(service).at(-1) }, { model: MODEL, upstream: "openrelay", status: "ok" });

    service.clock.now += 60_000;
    stall = true;
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(rows(service).slice(-2).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_timeout"], ["luminal", "ok"]]);
    assert.deepEqual(cooldowns(service), [], "the success reset the streak, so the second timeout within 120s does not cool");
  });

  it("leaves Open Relay serving the other models", async () => {
    const { service, token } = await member();
    service.setOpenRelay((body) => (body.model === "openrelay/deepseek-v4.1-flash" ? stalled() : answered()));
    service.setLuminal(answered);

    assert.equal((await chat(service, token)).status, 200);
    assert.equal((await chat(service, token)).status, 200);
    assert.deepEqual(cooldowns(service), [`openrelay:${MODEL}`], "no provider-wide wait");

    // Kimi is a dl Pro perk: an admin reaches it without a plan (openrelay-first.test.ts).
    const admin = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    const kimi = await chat(service, admin, KIMI);
    assert.equal(kimi.status, 200);
    assert.equal(service.calls.openrelay.length, 3, "Kimi still tries Open Relay first");
    assert.equal(service.calls.openrelay[2]!.body.model, "openrelay/kimi-k3.1-pro");
    assert.deepEqual({ ...rows(service).at(-1) }, { model: KIMI, upstream: "openrelay", status: "ok" });
    assert.deepEqual(cooldowns(service), [`openrelay:${MODEL}`], "never a bare openrelay");
  });

  it("still serves from a cooled upstream when it is the model's only one", async () => {
    // No Luminal key and no OpenRouter key: Open Relay is DeepSeek's only upstream.
    const { service, token } = await member({ LUMINAL_API_KEY: "", OPENROUTER_API_KEY: "" });
    let stall = true;
    service.setOpenRelay(() => (stall ? stalled() : answered()));

    assert.equal((await chat(service, token)).status, 503);
    assert.deepEqual(cooldowns(service), []);
    assert.equal((await chat(service, token)).status, 503);
    assert.deepEqual(cooldowns(service), [`openrelay:${MODEL}`]);

    stall = false;
    const served = await chat(service, token);
    assert.equal(served.status, 200, "a cooled upstream with no other is still tried, never refused");
    assert.equal(service.calls.openrelay.length, 3);
  });

  it("a failed cooldown write never fails the request", async () => {
    const { service, token } = await member();
    const directory = service.directory();
    directory.coolDownProvider = async () => {
      throw new Error("storage down");
    };
    service.setOpenRelay(stalled);
    service.setLuminal(answered);
    const response = await chat(service, token);
    assert.equal(response.status, 200);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_timeout"], ["luminal", "ok"]]);
  });

  it("non-stream timeouts never write a cooldown row", async () => {
    const { service, token } = await member();
    service.setOpenRelay(stalled);
    service.setLuminal(answeredJson);

    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await chatNonStream(service, token);
      assert.equal(response.status, 200);
      assert.deepEqual(cooldowns(service), [], "a non-stream timeout never counts toward the streak");
      assert.deepEqual(rows(service).slice(-2).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_timeout"], ["luminal", "ok"]]);
    }
  });

  it("a budget-clipped streaming hop timeout does not count toward the streak", async () => {
    const { service, token } = await member();
    service.setOpenRelay(() => {
      service.clock.now += 44_970;
      return Response.json({ error: { type: "api_error" } }, { status: 503 });
    });
    service.setLuminal(stalled);

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await chat(service, token);
      assert.equal(response.status, 503);
      assert.deepEqual(rows(service).slice(-2).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_error"], ["luminal", "upstream_timeout"]]);
    }
    assert.deepEqual(cooldowns(service), [], "a timeout clipped by the failover budget is not an upstream stall");
  });

  it("answers 503 upstream_timeout when the only upstream stalls", async () => {
    const { service, token } = await member({ LUMINAL_API_KEY: "", OPENROUTER_API_KEY: "" });
    service.setOpenRelay(stalled);
    const started = Date.now();
    const response = await chat(service, token);
    assert.equal(response.status, 503);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "upstream_timeout");
    assert.ok(Date.now() - started < 5_000, "gave up at the first-byte timeout, not a hang");
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["openrelay", "upstream_timeout"]]);
  });
});

describe("ENG-1103: a head-guard first-content cut after headers is a provider failure", () => {
  /** Open Relay answers 200 with SSE headers, then never sends a first content event. */
  const headersThenSilence = () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "text/event-stream" } });

  it("a streaming head-guard cut records a provider failure, not a content timeout", async () => {
    const { service, token } = await member({ ALWAYS_STREAM_UPSTREAM: "true" });
    service.setOpenRelay(headersThenSilence);
    service.setLuminal(answered);

    const response = await chat(service, token);
    assert.equal(response.status, 200);
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 1);
    assert.deepEqual(accounting(service)[0], {
      upstream: "openrelay",
      status: "upstream_timeout",
      upstream_error: 1,
      upstream_outcome: "error",
      charged_tokens: 0,
      cost_usd: 0,
      credit_usd: 0,
    });
    const breakdown = await service.directory().upstreamFailureBreakdown(service.clock.now);
    assert.deepEqual(breakdown, [{ upstream: "openrelay", model: MODEL, timeouts: 0, providerFailures: 1 }]);
    assert.equal("contentTimeouts" in breakdown[0]!, false, "no contentTimeouts key");
  });

  it("a streaming head-guard cut never cools the upstream", async () => {
    const { service, token } = await member({ ALWAYS_STREAM_UPSTREAM: "true" });
    service.setOpenRelay(headersThenSilence);
    service.setLuminal(answered);

    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await chat(service, token);
      assert.equal(response.status, 200);
      assert.equal(service.calls.openrelay.length, attempt + 1);
      assert.equal(service.calls.luminal.length, attempt + 1);
    }
    assert.deepEqual(cooldowns(service), []);
    const breakdown = await service.directory().upstreamFailureBreakdown(service.clock.now);
    assert.deepEqual(breakdown, [{ upstream: "openrelay", model: MODEL, timeouts: 0, providerFailures: 3 }]);
    assert.equal("contentTimeouts" in breakdown[0]!, false, "no contentTimeouts key");
  });

  it("a buffered non-stream client sees the same provider failure and no cooldown", async () => {
    const { service, token } = await member({ ALWAYS_STREAM_UPSTREAM: "true" });
    service.setOpenRelay(headersThenSilence);
    service.setLuminal(answeredJson);

    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await chatNonStream(service, token);
      assert.equal(response.status, 200);
      assert.equal(service.calls.openrelay.length, attempt + 1);
      assert.equal(service.calls.luminal.length, attempt + 1);
      assert.deepEqual(accounting(service)[attempt * 2], {
        upstream: "openrelay",
        status: "upstream_timeout",
        upstream_error: 1,
        upstream_outcome: "error",
        charged_tokens: 0,
        cost_usd: 0,
        credit_usd: 0,
      });
    }
    assert.deepEqual(cooldowns(service), []);
    const breakdown = await service.directory().upstreamFailureBreakdown(service.clock.now);
    assert.deepEqual(breakdown, [{ upstream: "openrelay", model: MODEL, timeouts: 0, providerFailures: 3 }]);
    assert.equal("contentTimeouts" in breakdown[0]!, false, "no contentTimeouts key");
  });

  it("a pre-header timeout still streak-cools", async () => {
    const { service, token } = await member({ ALWAYS_STREAM_UPSTREAM: "true" });
    service.setOpenRelay(stalled);
    service.setLuminal(answered);

    assert.equal((await chat(service, token)).status, 200);
    assert.equal((await chat(service, token)).status, 200);
    assert.ok(cooldowns(service).includes(`openrelay:${MODEL}`), "two pre-header timeouts cool the upstream");
    const breakdown = await service.directory().upstreamFailureBreakdown(service.clock.now);
    assert.deepEqual(breakdown, [{ upstream: "openrelay", model: MODEL, timeouts: 2, providerFailures: 0 }]);
  });

  it("a head-guard cut with no retry left answers 503 upstream_timeout", async () => {
    const { service, token } = await member({ ALWAYS_STREAM_UPSTREAM: "true", LUMINAL_API_KEY: "", OPENROUTER_API_KEY: "" });
    service.setOpenRelay(headersThenSilence);

    const response = await chat(service, token);
    assert.equal(response.status, 503);
    const body = (await response.json()) as any;
    assert.equal(body.error.code, "upstream_timeout");
    assert.deepEqual(accounting(service), [
      {
        upstream: "openrelay",
        status: "upstream_timeout",
        upstream_error: 1,
        upstream_outcome: "error",
        charged_tokens: 0,
        cost_usd: 0,
        credit_usd: 0,
      },
    ]);
    const breakdown = await service.directory().upstreamFailureBreakdown(service.clock.now);
    assert.deepEqual(breakdown, [{ upstream: "openrelay", model: MODEL, timeouts: 0, providerFailures: 1 }]);
  });
});
