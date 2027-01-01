import { describe, it } from "node:test";
import assert from "node:assert/strict";
// app.js imports cloudflare:workers, which the harness maps once it has loaded.
import { createInvite, createService, MODEL, sse, usage, type Service } from "./harness.js";

const { directoryResetRetryDelayMs, isDoOverloadError, isDoResetError, retryDoOverload } = await import("../src/app.js");
const { RESET_RETRY_DIRECTORY_METHODS, countedDirectory, retriesDirectoryReset } = await import("../src/directory-rpc.js");

/** The error a Directory DO throws when the deploy's new code replaces it ("reset because its code was updated"). */
const RESET = "Durable Object reset because its code was updated";
const OVERLOAD = "Durable Object is overloaded. Requests queued to long.";
const noSleep = async () => {};

describe("ENG-1240 Directory DO reset retry", () => {
  it("recognises only the DO code-update reset error, case-insensitively", () => {
    assert.equal(isDoResetError(new Error(RESET)), true);
    assert.equal(isDoResetError(new Error("durable object RESET because its code was updated")), true);
    assert.equal(isDoResetError(RESET), true);
    assert.equal(isDoResetError(new Error("Durable Object is overloaded. Requests queued for too long.")), false);
    assert.equal(isDoResetError(new Error("Durable Object reset for another reason")), false);
    assert.equal(isDoResetError(new Error("The operation timed out")), false);
    assert.equal(isDoResetError("not an error"), false);
    // The overload check is unchanged: the reset is not an overload error.
    assert.equal(isDoOverloadError(new Error(RESET)), false);
  });

  it("retries a reset error once, then rethrows a second reset error (no endless loop)", async () => {
    let attempts = 0;
    const slept: number[] = [];
    await assert.rejects(
      retryDoOverload(async () => {
        attempts++;
        throw new Error(RESET);
      }, { delays: [1, 1, 1], alsoRetry: () => true, resetRetryDelayMs: 100, random: () => 0, sleep: async (ms) => { slept.push(ms); } }),
      /reset because its code was updated/,
    );
    assert.equal(attempts, 2, "1 try + exactly one reset retry");
    assert.deepEqual(slept, [75], "one jittered delay (0.75x–1.25x of the reset delay)");
  });

  it("returns the value when the call succeeds on the retry after a reset", async () => {
    let attempts = 0;
    const value = await retryDoOverload(async () => {
      attempts++;
      if (attempts === 1) throw new Error(RESET);
      return "ok";
    }, { delays: [1, 1], alsoRetry: () => true, resetRetryDelayMs: 1, sleep: noSleep });
    assert.equal(value, "ok");
    assert.equal(attempts, 2);
  });

  it("the reset retry reuses the overload schedule after it: reset, then overload is still retried", async () => {
    let attempts = 0;
    const value = await retryDoOverload(async () => {
      attempts++;
      if (attempts === 1) throw new Error(RESET);
      if (attempts === 2) throw new Error(OVERLOAD);
      return "ok";
    }, { delays: [1, 1, 1], alsoRetry: () => true, resetRetryDelayMs: 1, sleep: noSleep });
    assert.equal(value, "ok");
    assert.equal(attempts, 3, "one reset retry, then the overload retry schedule");
  });

  it("does not retry a reset at all when the call is not idempotent (alsoRetry false)", async () => {
    let attempts = 0;
    await assert.rejects(
      retryDoOverload(async () => {
        attempts++;
        throw new Error(RESET);
      }, { delays: [1, 1, 1], alsoRetry: () => false, resetRetryDelayMs: 1, sleep: noSleep }),
      /reset because its code was updated/,
    );
    assert.equal(attempts, 1, "a write that is not idempotent is never asked again after a reset");
  });

  it("directory(c): an idempotent read is asked again once after a reset; a money write is not", async () => {
    const calls: Record<string, number> = { getPerson: 0, overrides: 0, recordRequest: 0, settle: 0, recordPayment: 0 };
    const stub = {
      async getPerson() {
        calls.getPerson!++;
        throw new Error(RESET);
      },
      async overrides() {
        calls.overrides!++;
        throw new Error(RESET);
      },
      async recordRequest() {
        calls.recordRequest!++;
        throw new Error(RESET);
      },
      async settle() {
        calls.settle!++;
        throw new Error(RESET);
      },
      async recordPayment() {
        calls.recordPayment!++;
        throw new Error(RESET);
      },
    };
    const c = { env: { DIRECTORY: { getByName: () => stub }, DO_OVERLOAD_RETRY_MS: "1,1" } };
    const { directory } = await import("../src/app.js");
    const dir = directory(c as never) as unknown as {
      getPerson(): Promise<unknown>;
      overrides(): Promise<unknown>;
      recordRequest(): Promise<unknown>;
      settle(): Promise<unknown>;
      recordPayment(): Promise<unknown>;
    };
    await assert.rejects(dir.getPerson(), /reset because/);
    assert.equal(calls.getPerson, 2, "GET read: 1 try + 1 reset retry");
    await assert.rejects(dir.overrides(), /reset because/);
    assert.equal(calls.overrides, 2, "GET read: 1 try + 1 reset retry");
    await assert.rejects(dir.recordRequest(), /reset because/);
    assert.equal(calls.recordRequest, 1, "spend write: never retried after a reset");
    await assert.rejects(dir.settle(), /reset because/);
    assert.equal(calls.settle, 1, "spend write: never retried after a reset");
    await assert.rejects(dir.recordPayment(), /reset because/);
    assert.equal(calls.recordPayment, 1, "billing write: never retried after a reset");
  });

  it("countedDirectory without retryOnReset never retries a reset (cron/background proxies keep their old rule)", async () => {
    let calls = 0;
    const stub = {
      async someRead() {
        calls++;
        throw new Error(RESET);
      },
    };
    const dir = countedDirectory(stub, () => "cron:x", () => 0, [1, 1, 1]) as unknown as { someRead(): Promise<unknown> };
    await assert.rejects(dir.someRead(), /reset because/);
    assert.equal(calls, 1);
  });

  it("the reset-retry list is reads only: no money write or billing method is in it", () => {
    for (const method of ["recordRequest", "settle", "recordPayment", "markCheckoutExpired", "markBillingEvent", "grantTopup", "claimReferralReward", "logEmailEntries"]) {
      assert.equal(RESET_RETRY_DIRECTORY_METHODS.has(method), false, `${method} must never be retried after a reset`);
      assert.equal(retriesDirectoryReset(method), false);
    }
    for (const method of ["gate", "overrides", "getPerson", "freePlanWeek"]) {
      assert.equal(retriesDirectoryReset(method), true, `${method} is a pure read`);
    }
    assert.equal(directoryResetRetryDelayMs, 200, "same first delay as the ENG-1180 overload retry");
  });
});

/** A signed-in member on a fresh service; the Directory DO behind the handler takes injected faults. */
async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; directory: Record<string, (...a: unknown[]) => Promise<unknown>>; cache: RuntimeCache }> {
  const cache: RuntimeCache = { busted: 0, callers: new Map() };
  const service = await createService({ DO_OVERLOAD_RETRY_MS: "1,1", ...vars }, { runtimeCache: cache });
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
  // Signing in warmed the isolate's runtime cache; start each test with a cold gate read.
  cache.gate = undefined;
  cache.stale = undefined;
  cache.callers?.clear();
  const directory = (service.env.DIRECTORY as unknown as { getByName(name: string): Record<string, (...a: unknown[]) => Promise<unknown>> }).getByName("directory");
  return { service, token, directory, cache };
}

type RuntimeCache = { gate?: unknown; stale?: unknown; busted: number; callers?: Map<number, unknown> };

const chat = (service: Service, token: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

const GET_ROUTES = ["/v1/plans", "/v1/status"];

describe("ENG-1240 deploy reset: Directory reads through the Worker", () => {
  it("a GET route whose gate read resets is served (the gate read retried once)", async () => {
    const { service, directory } = await member();
    const realGate = directory.gate!.bind(directory);
    let resets = 0;
    directory.gate = async (...args: unknown[]) => {
      resets++;
      if (resets === 1) throw new Error(RESET);
      return realGate(...args);
    };
    try {
      const response = await service.request("GET", "/v1/plans");
      assert.equal(response.status, 200);
      assert.equal(resets, 2, "the gate read reset and the request was asked again");
    } finally {
      directory.gate = realGate;
    }
  });

  it("a GET that resets twice fails (one reset retry per gate read, never a loop)", async () => {
    const { service, directory } = await member();
    const realGate = directory.gate!.bind(directory);
    let resets = 0;
    directory.gate = async (...args: unknown[]) => {
      resets++;
      if (resets <= 2) throw new Error(RESET);
      return realGate(...args);
    };
    try {
      await assert.rejects(service.request("GET", "/v1/plans"), /reset because/, "two resets in a row: the error reaches the client, not an endless retry");
      assert.equal(resets, 2, "1 try + 1 retry = 2 attempts");
    } finally {
      directory.gate = realGate;
    }
  });
});

describe("ENG-1240 deploy reset: POST /v1/chat/completions", () => {
  it("retries once when the request's gate read resets (directoryGate), then answers 200 from the upstream", async () => {
    const { service, token, directory } = await member();
    const realGate = directory.gate!.bind(directory);
    let gateCalls = 0;
    directory.gate = async (...args: unknown[]) => {
      gateCalls++;
      if (gateCalls === 1) throw new Error(RESET);
      return realGate(...args);
    };
    try {
      const response = await chat(service, token);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(gateCalls, 2, "gate: 1 try + 1 reset retry");
      assert.equal(service.calls.openRouter.length, 1, "the upstream was reached once");
    } finally {
      directory.gate = realGate;
    }
  });

  it("a gate read that resets twice: the per-read retry gives up, then the chat-level retry runs the request once more and succeeds", async () => {
    const { service, token, directory } = await member();
    const realGate = directory.gate!.bind(directory);
    let gateCalls = 0;
    directory.gate = async (...args: unknown[]) => {
      gateCalls++;
      // Two resets exhaust the gate read's one retry; the chat-level retry then re-runs the request
      // from the top (nothing reserved, nothing sent upstream) and the third gate read answers.
      if (gateCalls <= 2) throw new Error(RESET);
      return realGate(...args);
    };
    try {
      const response = await chat(service, token);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(gateCalls, 3, "two gate reads in the first run, one in the chat-level retry");
      assert.equal(service.calls.openRouter.length, 1, "one upstream call in total");
    } finally {
      directory.gate = realGate;
    }
  });

  it("does NOT retry once an upstream byte has been sent or an account reservation was made", async () => {
    const { chatRetryAllowed } = await import("../src/app.js");
    // The decision chatWithRetry makes on a reset or overload error: retry only before any
    // reservation and any upstream send (state.sent = the chat's fetch wrapper started a provider call).
    assert.equal(chatRetryAllowed({ sent: false, reserved: false }, new Error(RESET)), true, "pre-upstream reset: retried once");
    assert.equal(chatRetryAllowed({ sent: true, reserved: false }, new Error(RESET)), false, "after an upstream byte: never re-sent upstream");
    assert.equal(chatRetryAllowed({ sent: false, reserved: true }, new Error(RESET)), false, "after the account reservation: never run again");
    assert.equal(chatRetryAllowed({ sent: true, reserved: true }, new Error(RESET)), false);
    assert.equal(chatRetryAllowed({ sent: false, reserved: false }, new Error(OVERLOAD)), true, "pre-upstream overload: retried once");
    assert.equal(chatRetryAllowed({ sent: true, reserved: false }, new Error(OVERLOAD)), false, "after an upstream byte: never re-sent upstream");
    assert.equal(chatRetryAllowed({ sent: false, reserved: true }, new Error(OVERLOAD)), false, "after the account reservation: never run again");
    assert.equal(chatRetryAllowed({ sent: false, reserved: false }, new Error("boom")), false);
  });

  it("an answer from the upstream is sent once and not re-sent when the request succeeded after a stream", async () => {
    const { service, token } = await member();
    service.setOpenRouter(() => sse([JSON.stringify({ choices: [{ delta: { content: "hi" } }] }), JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })]));
    const response = await chat(service, token, { stream: true });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(service.calls.openRouter.length, 1, "one provider call, no duplicate upstream send");
  });

  it("stop-loss hold is a money write: the request is marked past its retry point before admitUncapped takes the hold", async () => {
    const { admitUncapped } = await import("../src/app.js");
    const order: string[] = [];
    const c = {
      env: {
        STOPLOSS: {
          getByName: () => ({
            admit: async () => {
              order.push("admit");
              throw new Error(RESET);
            },
          }),
        },
      },
      now: () => 0,
      onReserve: () => {
        order.push("reserve");
      },
    };
    const verdict = await admitUncapped(c as never, { account: 100, plan: "plus", estimateUsd: 0.01 });
    // A reset from the stop-loss DO is swallowed by stopLossCall (served capped); and the marker
    // was set before the hold was attempted, so chatCompletions will not run the request again.
    assert.deepEqual(order, ["reserve", "admit"], "onReserve runs before the stop-loss admit call");
    assert.deepEqual(verdict, { ok: false, reason: "unavailable" });
  });

  it("a reset from the stop-loss step is not retried: the hold is attempted once and the request is served once", async () => {
    const service = await createService({
      DO_OVERLOAD_RETRY_MS: "1,1",
      OPEN_ADMISSION: "true",
      DL_ONLY: "false",
      PAID_PLANS: "true",
      OPENAI_API_KEY: "sk_test_dummy",
      LUMINAL_API_KEY: "sk_test_dummy",
      OPENRELAY_API_KEY: "sk_test_dummy",
      OPENRELAY_STATUS: "on",
      DEEPSEEK_UNCAPPED_TEST: "true",
    });
    await service.activateStopLoss();
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * 86_400_000, eventAt: 1 });
    await service.account(100).setPlanTier("plus");
    const sl = service.stopLoss() as { admit: (...a: unknown[]) => Promise<unknown> };
    const realAdmit = sl.admit.bind(sl);
    let admits = 0;
    sl.admit = async (...args: unknown[]) => {
      admits++;
      throw new Error(RESET);
    };
    try {
      const response = await chat(service, token);
      assert.equal(response.status, 200, "a reset at the stop-loss hold serves the request capped, it is not re-run");
      await response.text();
      assert.equal(admits, 1, "the stop-loss hold was attempted once, never a second time");
      assert.equal(service.calls.luminal.length + service.calls.openRouter.length + service.calls.openai.length, 1, "one upstream call");
    } finally {
      sl.admit = realAdmit;
    }
  });

  it("non-idempotent POSTs are not retried: a reset on a write endpoint surfaces as an error, not a second attempt", async () => {
    const { service, token, directory } = await member();
    // POST /v1/events is a write (recordEvents). A reset thrown by that write is not retried: the
    // write is attempted once and the request fails (the harness lets the handler's error throw).
    const realRecordEvents = directory.recordEvents!.bind(directory);
    let writes = 0;
    directory.recordEvents = async (...args: unknown[]) => {
      writes++;
      throw new Error(RESET);
    };
    try {
      await assert.rejects(service.request("POST", "/v1/events", { token, body: { events: [{ type: "session_start", sessionId: "s1" }] } }), /reset because/);
      assert.equal(writes, 1, "the write was attempted once, never twice");
    } finally {
      directory.recordEvents = realRecordEvents;
    }
  });
});
