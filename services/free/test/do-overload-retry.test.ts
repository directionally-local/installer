import { describe, it } from "node:test";
import assert from "node:assert/strict";
// app.js imports cloudflare:workers, which the harness maps once it has loaded.
import "./harness.js";

const { DIRECTORY_RETRY_MAX_WAIT_MS, directory, directoryRetryDelays, isDoOverloadError, retryDoOverload } = await import("../src/app.js");
const { GATE_OVERLOAD_RETRY_MAX_WAIT_MS, countedDirectory, directoryGate, gateOverloadRetryDelays, gateRetryPlan } = await import("../src/directory-rpc.js");

const OVERLOAD = "Durable Object is overloaded. Requests queued for too long.";
const noSleep = async () => {};

describe("ENG-1180 Directory DO overload retry", () => {
  it("exports the default retry delays and max wait", () => {
    assert.deepEqual(directoryRetryDelays, [200, 400, 800, 1500, 2500, 3500]);
    assert.equal(DIRECTORY_RETRY_MAX_WAIT_MS, 9000);
  });

  it("gives the gate read a longer overload retry window than other Directory calls (ENG-1180 step 4)", () => {
    const total = gateOverloadRetryDelays.reduce((sum, ms) => sum + ms, 0);
    assert.equal(total, 30_000, "the gate retry delays add up to the 30 s cap");
    assert.ok(gateOverloadRetryDelays.length > directoryRetryDelays.length);
    assert.equal(GATE_OVERLOAD_RETRY_MAX_WAIT_MS, 30_000);
    assert.deepEqual(gateOverloadRetryDelays.slice(0, directoryRetryDelays.length), directoryRetryDelays, "starts with the default schedule");
  });

  it("gateRetryPlan: long schedule only when no usable fallback exists (default env, no test override)", () => {
    // A real env has no DO_OVERLOAD_RETRY_MS: these are the schedules production uses.
    const env = {} as { DO_OVERLOAD_RETRY_MS?: string };
    assert.deepEqual(gateRetryPlan(env, false), { delays: gateOverloadRetryDelays, maxWaitMs: 30_000 }, "no fallback: the 30 s schedule");
    assert.deepEqual(gateRetryPlan(env, true), { delays: directoryRetryDelays, maxWaitMs: 9000 }, "usable fallback: the default ~9 s schedule");
    // The test override (DO_OVERLOAD_RETRY_MS) applies to both, as other retried Directory calls do.
    assert.deepEqual(gateRetryPlan({ DO_OVERLOAD_RETRY_MS: "1,2" }, false), { delays: [1, 2] });
    assert.deepEqual(gateRetryPlan({ DO_OVERLOAD_RETRY_MS: "1,2" }, true), { delays: [1, 2] });
  });

  it("the long gate schedule waits at most 30 s in total and jitters each delay within 0.75x–1.25x (default env)", async () => {
    // The real 30 s schedule, with a fake sleep so the test does not wait: total waited never
    // exceeds the 30 s cap and the attempt count is bounded (1 try + at most the delay list).
    const slept: number[] = [];
    let attempts = 0;
    await assert.rejects(
      retryDoOverload(async () => {
        attempts++;
        throw new Error(OVERLOAD);
      }, { delays: gateOverloadRetryDelays, maxWaitMs: GATE_OVERLOAD_RETRY_MAX_WAIT_MS, random: () => 1, sleep: async (ms) => { slept.push(ms); } }),
      /overloaded/,
    );
    const waited = slept.reduce((sum, ms) => sum + ms, 0);
    assert.ok(waited <= 30_000, `total wait ${waited} ms is capped at 30 s`);
    assert.ok(waited >= 30_000 * 0.75, `waited out the whole window (${waited} ms) before giving up`);
    assert.ok(attempts <= gateOverloadRetryDelays.length + 1, "at most 1 try + one per delay");
    assert.ok(slept.every((ms) => ms <= 30_000), "no single wait exceeds the cap");
    // Lowest jitter: every delay is 0.75x of its base.
    const low: number[] = [];
    let lowAttempts = 0;
    await assert.rejects(
      retryDoOverload(async () => {
        lowAttempts++;
        throw new Error(OVERLOAD);
      }, { delays: gateOverloadRetryDelays, maxWaitMs: GATE_OVERLOAD_RETRY_MAX_WAIT_MS, random: () => 0, sleep: async (ms) => { low.push(ms); } }),
      /overloaded/,
    );
    assert.equal(lowAttempts, gateOverloadRetryDelays.length + 1);
    assert.ok(low[0]! >= Math.round(gateOverloadRetryDelays[0]! * 0.75), "jitter never below 0.75x");
    assert.ok(low.every((ms, i) => ms >= Math.round(gateOverloadRetryDelays[i]! * 0.75)), "every delay respects the 0.75x floor");
  });

  it("directoryGate: retries the runtime gate read on the override schedule; directory(c) keeps the default for every method", async () => {
    const calls: Record<string, number> = { gate: 0, other: 0 };
    const stub = {
      async gate() {
        calls.gate!++;
        throw new Error(OVERLOAD);
      },
      async other() {
        calls.other!++;
        throw new Error(OVERLOAD);
      },
    };
    const c = (env: Record<string, unknown>) => ({ env: { DIRECTORY: { getByName: () => stub }, ...env } });
    // Test override env: the schedule is the DO_OVERLOAD_RETRY_MS list, one try + its length.
    await assert.rejects(directoryGate(c({ DO_OVERLOAD_RETRY_MS: "1,1,1" }) as never, [], false), /overloaded/);
    assert.equal(calls.gate, 4, "gate retried with the override schedule: 1 try + 3 retries");
    // directory(c) itself keeps the default schedule for every other method (admin views, personLimits).
    const dir = directory(c({ DO_OVERLOAD_RETRY_MS: "1" }) as never) as unknown as { gate(): Promise<unknown>; other(): Promise<unknown> };
    await assert.rejects(dir.gate(), /overloaded/);
    const gateCallsFromProxy = calls.gate;
    assert.equal(gateCallsFromProxy, 4 + 2, "a plain directory(c).gate call retries on the default override (1 try + 1 retry)");
    await assert.rejects(dir.other(), /overloaded/);
    assert.equal(calls.other, 2, "other methods keep the default schedule: 1 try + 1 retry");
  });

  it("countedDirectory retries every method on the default schedule", async () => {
    let calls = 0;
    const stub = {
      async other() {
        calls++;
        throw new Error(OVERLOAD);
      },
    };
    const dir = countedDirectory(stub, () => "POST /v1/chat/completions", () => 0, [1, 1, 1]) as unknown as { other(): Promise<unknown> };
    await assert.rejects(dir.other(), /overloaded/);
    assert.equal(calls, 4, "1 try + 3 retries");
  });

  it("recognises only the overload error case-insensitively", () => {
    assert.equal(isDoOverloadError(new Error(OVERLOAD)), true);
    assert.equal(isDoOverloadError(new Error("durable object is OVERLOADED")), true);
    assert.equal(isDoOverloadError(new Error("boom")), false);
    assert.equal(isDoOverloadError(new Error("Durable Object is busy")), false);
    assert.equal(isDoOverloadError(new Error("Durable Object exceeded its CPU time limit")), false);
    assert.equal(isDoOverloadError(new Error("Durable Object reset because its code was updated")), false);
    assert.equal(isDoOverloadError(new Error("The RPC receiver was aborted")), false);
    assert.equal(isDoOverloadError(new Error("The operation timed out")), false);
    assert.equal(isDoOverloadError(new Error("connection lost")), false);
    assert.equal(isDoOverloadError(new Error("fetch failed")), false);
    assert.equal(isDoOverloadError("not an error"), false);
  });

  it("retries the overload error and returns the value once a later attempt succeeds", async () => {
    let attempts = 0;
    const value = await retryDoOverload(async () => {
      attempts++;
      if (attempts < 3) throw new Error(OVERLOAD);
      return "ok";
    }, { delays: [1, 1, 1], sleep: noSleep });
    assert.equal(value, "ok");
    assert.equal(attempts, 3);
  });

  it("does not retry a different error and rejects after exactly one attempt", async () => {
    let attempts = 0;
    await assert.rejects(
      retryDoOverload(async () => {
        attempts++;
        throw new Error("boom");
      }, { delays: [1, 1, 1], sleep: noSleep }),
      /boom/,
    );
    assert.equal(attempts, 1);
  });

  it("gives up after the delay list and rethrows the last error", async () => {
    let attempts = 0;
    const delays = [1, 1];
    await assert.rejects(
      retryDoOverload(async () => {
        attempts++;
        throw new Error(`${OVERLOAD} attempt ${attempts}`);
      }, { delays, sleep: noSleep }),
      /attempt 3/,
    );
    assert.equal(attempts, delays.length + 1);
  });

  it("jitters each delay by 0.75x to 1.25x of the base", async () => {
    const slept: number[] = [];
    const sleep = async (ms: number) => { slept.push(ms); };
    let attempts = 0;
    await assert.rejects(
      retryDoOverload(async () => {
        attempts++;
        throw new Error(OVERLOAD);
      }, { delays: [100, 100], random: () => 0, sleep }),
      /overloaded/,
    );
    assert.deepEqual(slept, [75, 75]);
    assert.equal(attempts, 3);

    const sleptHigh: number[] = [];
    await assert.rejects(
      retryDoOverload(async () => {
        throw new Error(OVERLOAD);
      }, { delays: [100], random: () => 1, sleep: async (ms) => { sleptHigh.push(ms); } }),
      /overloaded/,
    );
    assert.deepEqual(sleptHigh, [125]);
  });

  it("never waits more than the remaining budget and stops when it is exhausted", async () => {
    const slept: number[] = [];
    let attempts = 0;
    await assert.rejects(
      retryDoOverload(async () => {
        attempts++;
        throw new Error(OVERLOAD);
      }, { delays: [1000, 1000, 1000], maxWaitMs: 300, random: () => 1, sleep: async (ms) => { slept.push(ms); } }),
      /overloaded/,
    );
    assert.deepEqual(slept, [300]);
    assert.equal(attempts, 2);
  });

  it("directory(c) proxies stub methods through the retry and passes properties through", async () => {
    let calls = 0;
    const fakeStub = {
      name: "directory",
      async flaky() {
        calls++;
        if (calls === 1) throw new Error(OVERLOAD);
        return `${this.name}:ok`;
      },
      async boom() {
        throw new Error("boom");
      },
    };
    const c = { env: { DIRECTORY: { getByName: () => fakeStub }, DO_OVERLOAD_RETRY_MS: "1,1" } };
    const stub = directory(c as never) as unknown as { name: string; flaky(): Promise<string>; boom(): Promise<unknown> };
    assert.equal(stub.name, "directory");
    assert.equal(await stub.flaky(), "directory:ok");
    assert.equal(calls, 2);
    await assert.rejects(stub.boom(), /boom/);
    assert.equal(directory(c as never), stub);
  });

  it("calls Cloudflare RPC method proxies without reading .apply on them", async () => {
    // Cloudflare DO stubs return a callable Proxy per RPC method: reading `.apply` on it is an RPC
    // lookup for a method named "apply", which fails ("The RPC receiver does not implement the method \"apply\"").
    const rpcMethod = (impl: (...args: unknown[]) => Promise<unknown> | unknown) =>
      new Proxy(impl, {
        get(target, prop, receiver) {
          if (prop === "apply") {
            return () => {
              throw new Error('The RPC receiver does not implement the method "apply".');
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    let calls = 0;
    const fakeStub = {
      method: rpcMethod(async (arg: unknown) => {
        calls++;
        if (calls === 1) throw new Error(OVERLOAD);
        return `got:${String(arg)}`;
      }),
    };
    const c = { env: { DIRECTORY: { getByName: () => fakeStub }, DO_OVERLOAD_RETRY_MS: "1,1" } };
    const stub = directory(c as never) as unknown as { method(arg: unknown): Promise<string> };
    assert.equal(await stub.method("x"), "got:x");
    assert.equal(calls, 2);
  });

  it("does not double-charge a spend write when the overload error is retried", async () => {
    let attempts = 0;
    let charges = 0;
    const fakeStub = {
      async recordRequest() {
        attempts++;
        // The overload error is thrown before the DO runs the call, so no charge was recorded.
        if (attempts === 1) throw new Error(OVERLOAD);
        charges++;
        return "recorded";
      },
    };
    const c = { env: { DIRECTORY: { getByName: () => fakeStub }, DO_OVERLOAD_RETRY_MS: "1,1" } };
    const stub = directory(c as never) as unknown as { recordRequest(): Promise<string> };
    assert.equal(await stub.recordRequest(), "recorded");
    assert.equal(attempts, 2);
    assert.equal(charges, 1);
  });

  it("does not retry a timeout after a spend write may have run", async () => {
    let attempts = 0;
    let charges = 0;
    const fakeStub = {
      async charge() {
        attempts++;
        charges++;
        throw new Error("The operation timed out");
      },
    };
    const c = { env: { DIRECTORY: { getByName: () => fakeStub }, DO_OVERLOAD_RETRY_MS: "1,1" } };
    const stub = directory(c as never) as unknown as { charge(): Promise<unknown> };
    await assert.rejects(stub.charge(), /timed out/);
    assert.equal(attempts, 1);
    assert.equal(charges, 1);
  });
});
