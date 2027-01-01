import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { completion, createInvite, createService, MODEL, usage, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

// After the harness: app.js loads cloudflare:workers, which the harness's loader resolves.
const { RUNTIME_STALE_MAX_MS } = await import("../src/app.js");

/**
 * ENG-1180: the Worker keeps the last caller-less Directory gate() answer per handler/isolate for
 * 30 s (RUNTIME_CACHE_MS in app.ts), so a Directory reset or restart (Cloudflare-side or a deploy)
 * does not queue every request behind one cold object. An admin config write drops it at once;
 * a fresh isolate starts with no cache. A request that names a caller still reads its own person
 * from the Directory; when that read fails it is served the shared gate plus that caller's own
 * cached person record (5 min), and a caller with nothing cached fails closed.
 */

type Cache = { gate?: { gate: unknown; at: number }; stale?: { gate: unknown; at: number }; busted: number; pending?: unknown; callers?: Map<number, unknown> };

/** The fake Directory Durable Object behind the handler (fault injection on its RPC methods). */
const directoryStub = (service: Service) =>
  (service.env.DIRECTORY as unknown as { getByName(name: string): { gate: (...args: unknown[]) => Promise<unknown> } }).getByName("directory");

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; cookie: string; cache: Cache }> {
  const cache: Cache = { busted: 0 };
  // Fast overload retry (ms) so the overloaded-gate tests finish quickly; prod uses the defaults.
  const service = await createService({ DO_OVERLOAD_RETRY_MS: "1,1", ...vars }, { runtimeCache: cache });
  const cookie = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
  // Signing in (and the invite) already exercised caller-less routes; start each test cold.
  cache.gate = undefined;
  cache.stale = undefined;
  cache.callers?.clear();
  return { service, token, cookie, cache };
}

const chat = (service: Service, token: string) =>
  service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });

const callerLess = async (service: Service) => (await service.request("GET", "/v1/plans")).status;
const callerLessStatus = async (service: Service) => (await service.request("GET", "/v1/status")).status;

describe("ENG-1180 runtime gate cache", () => {
  it("reuses the cached caller-less gate inside 30 s and re-reads it after the window", async () => {
    const { service, cache } = await member();
    assert.ok(cache, "the handler exposes its runtime cache");
    assert.equal(cache.gate, undefined, "a fresh isolate starts cold");
    assert.equal(await callerLess(service), 200);
    const first = cache.gate;
    assert.ok(first, "the first caller-less request filled the cache");
    service.clock.now += 1_000;
    assert.equal(await callerLess(service), 200);
    assert.equal(cache.gate, first, "a second caller-less request inside 30 s reused the cached gate");
    service.clock.now += 31_000;
    assert.equal(await callerLess(service), 200);
    const second = cache.gate as Cache["gate"];
    assert.ok(second && second !== first && second.at > (first as { at: number }).at, "after RUNTIME_CACHE_MS the gate is read again");
  });

  it("retries the gate read on the overload error: gate fails overloaded twice then succeeds -> chat 200 (ENG-1180 step 4)", async () => {
    const { service, token } = await member();
    service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0)));
    // A cold isolate after a deploy switch: no cached gate or person, so the request's own gate
    // read is what runs. The Directory answers overloaded twice, then answers normally.
    const object = (service.env.DIRECTORY as unknown as { getByName(name: string): { gate: (...a: unknown[]) => Promise<unknown> } }).getByName("directory");
    const realGate = object.gate.bind(object);
    let calls = 0;
    object.gate = async (...args: unknown[]) => {
      calls++;
      if (calls <= 2) throw new Error("Durable Object is overloaded. Requests queued for too long.");
      return realGate(...args);
    };
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(calls, 3, "the gate read was retried twice on the overload error, then succeeded");
    await service.settle();
    object.gate = realGate;
  });

  it("chat returns 200 while the Directory gate throws overloaded, once a caller-less gate and the caller's person are cached", async () => {
    const { service, token, cache } = await member();
    service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0)));
    assert.equal(await callerLess(service), 200);
    assert.ok(cache.gate, "cached");
    // The caller signed in before the outage: their own gate(person) read is cached too.
    assert.equal((await chat(service, token)).status, 200);
    await service.settle();
    // The Directory now throws the overload error on every read (no retry helps).
    const object = (service.env.DIRECTORY as unknown as { getByName(name: string): { gate: (...a: unknown[]) => Promise<unknown> } }).getByName("directory");
    object.gate = async () => {
      throw new Error("Durable Object is overloaded. Requests queued for too long.");
    };
    service.clock.now += 31_000;
    // Past the 30 s window the caller-less gate is re-read and fails; the last successful gate is
    // the stale fallback (10 min cap) and the caller's cached person is 31 s old (5 min cap).
    // A caller request reads its own gate(person): that fails, the shared cached gate plus this
    // caller's cached person serve the request.
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    // A caller-less request inside the window never touches the Directory, and after the window
    // it is served the stale shared gate (within the 10 min cap).
    assert.equal(await callerLess(service), 200);
    assert.equal(await callerLessStatus(service), 200);
  });

  it("starts cold on a fresh isolate: with the Directory overloaded, a caller-less request fails", async () => {
    const { service, cache } = await member();
    assert.equal(cache.gate, undefined);
    const object = (service.env.DIRECTORY as unknown as { getByName(name: string): { gate: (...a: unknown[]) => Promise<unknown> } }).getByName("directory");
    object.gate = async () => {
      throw new Error("Durable Object is overloaded. Requests queued for too long.");
    };
    // The handler's own fault boundary turns the failed Directory read into a 5xx response; what
    // matters is that no 200 came from a cached gate.
    await assert.rejects(async () => {
      const response = await service.request("GET", "/v1/plans");
      assert.notEqual(response.status, 200, "no cached gate to fall back to while the Directory is down");
    }, /overloaded|Directory/i);
  });

  it("an admin config write busts the cache immediately", async () => {
    const { service, cookie, cache } = await member();
    assert.equal(await callerLess(service), 200);
    const first = cache.gate;
    assert.ok(first);
    service.clock.now += 1_000;
    const set = await service.request("POST", "/admin/config", { headers: { cookie }, body: { "providerStatus.openrouter": "paused" } });
    assert.equal(set.status, 200, await set.clone().text());
    assert.equal(cache.gate, undefined, "the write dropped the cached gate");
    assert.equal(await callerLess(service), 200);
    const second = cache.gate as Cache["gate"];
    assert.ok(second && second !== first && second.at > (first as { at: number }).at, "the next caller-less request read the Directory again");
  });

  it("a caller request reads its own person from the Directory every time and never fills the shared caller-less gate", async () => {
    const { service, token, cache } = await member();
    service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0)));
    assert.equal((await chat(service, token)).status, 200);
    await service.settle();
    // A caller request never reads or fills the shared caller-less gate.
    assert.equal(cache.gate, undefined, "a caller request never fills the shared caller-less gate");
    assert.equal(cache.stale, undefined);
    // Prove the caller path reads the Directory every time: count gate() calls over two caller
    // reads (caller-authenticated /v1/me reads runtime(c) and settles nothing).
    const object = directoryStub(service);
    const realGate = object.gate.bind(object);
    let calls = 0;
    object.gate = async (...args: unknown[]) => {
      calls++;
      return realGate(...args);
    };
    const meRoute = async () => (await service.request("GET", "/v1/me", { token })).status;
    assert.equal(await meRoute(), 200);
    const afterFirst = calls;
    assert.ok(afterFirst > 0, "the caller read asked the Directory for its own gate(person)");
    assert.equal(await meRoute(), 200);
    assert.ok(calls > afterFirst, "the next caller read asked the Directory again, not a shared cache");
    object.gate = realGate;
    assert.equal(cache.gate, undefined, "caller reads never filled the shared caller-less gate");
    assert.equal(cache.stale, undefined);
  });

  it("with the Directory overloaded, a blocked caller is still refused (403 blocked), not served", async () => {
    const { service, token, cookie, cache } = await member();
    service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0)));
    assert.equal(await callerLess(service), 200);
    // The account is blocked while the Directory is still up (the block write is by an admin).
    assert.equal((await service.request("POST", "/admin/people/100/block", { headers: { cookie } })).status, 200);
    // A caller read while the Directory is up caches the blocked person record for this caller.
    const refused = await chat(service, token);
    assert.equal(refused.status, 403, await refused.clone().text());
    assert.equal(((await refused.json()) as { error?: { code?: string } }).error?.code, "blocked");
    const cached = (cache.callers as Map<number, { person?: { blocked?: boolean }; gate?: unknown }> | undefined)?.get(100);
    assert.equal(cached?.person?.blocked, true, "the caller's cached person is blocked (fallback material)");
    // Now the Directory is overloaded: the caller's own gate(person) read fails and the fallback
    // serves the shared gate plus this caller's cached blocked person, so the chat is still refused.
    directoryStub(service).gate = async () => {
      throw new Error("Durable Object is overloaded. Requests queued for too long.");
    };
    const response = await chat(service, token);
    assert.equal(response.status, 403, await response.clone().text());
    assert.equal(((await response.json()) as { error?: { code?: string } }).error?.code, "blocked");
  });

  it("with the Directory overloaded, a caller with no cached person gets an error, not a 200", async () => {
    const { service, token } = await member();
    service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0)));
    assert.equal(await callerLess(service), 200, "shared caller-less gate cached");
    // The caller has never made a successful gate(person) read: nothing per-caller is cached.
    directoryStub(service).gate = async () => {
      throw new Error("Durable Object is overloaded. Requests queued for too long.");
    };
    await assert.rejects(async () => {
      const response = await chat(service, token);
      assert.notEqual(response.status, 200, "no cached person to fall back to while the Directory is down");
    }, /overloaded|Directory/i);
  });

  it("the stale fallback expires after RUNTIME_STALE_MAX_MS", async () => {
    const { service, token, cache } = await member();
    service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0)));
    assert.equal(await callerLess(service), 200);
    assert.ok(cache.stale, "stale copy cached");
    // The Directory now fails on every read (a non-overload error, so no ~9 s retry loop).
    const object = directoryStub(service);
    const realGate = object.gate.bind(object);
    object.gate = async () => {
      throw new Error("Directory unavailable");
    };
    // Inside the cap the cached gate is still young enough to serve a caller-less request.
    service.clock.now += RUNTIME_STALE_MAX_MS - 1_000;
    assert.equal(await callerLess(service), 200, "inside the cap the fallback serves");
    // Past the cap the cached gate is too old to trust and the request fails.
    service.clock.now += 2_000;
    await assert.rejects(async () => {
      const response = await callerLess(service);
      assert.notEqual(response, 200, "stale beyond the cap is not served");
    }, /Directory unavailable/);
    object.gate = realGate;
  });
});

/**
 * ENG-1180 step 4: the gate read's overload retry schedule in production (no DO_OVERLOAD_RETRY_MS
 * test override). With a usable cached fallback the default ~9 s schedule applies, so the fallback
 * answer is reached quickly; with no fallback the long 30 s schedule applies (gateRetryPlan).
 * Fake timers (node:test mock.timers) advance the retry waits, so the tests do not wait in real time.
 */
describe("ENG-1180 gate overload retry schedule (default env, fake timers)", () => {
  const OVERLOAD = "Durable Object is overloaded. Requests queued for too long.";

  /** Run fn() with fake setTimeout; tick fake time until the promise settles. */
  async function runWithFakeTimers<T>(fn: () => Promise<T>): Promise<T> {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let done = false;
      const pending = fn().finally(() => { done = true; });
      pending.catch(() => {});
      // 2000 x 25 ms = 50 s of fake time: enough for the long 30 s gate schedule on the first
      // attempt, the short ~9 s schedule on the ENG-1240 top-level retry, plus the retry wait.
      for (let i = 0; i < 2000 && !done; i++) {
        // Let the promise chain run to its next await of a timer, then advance fake time.
        for (let j = 0; j < 4; j++) await new Promise((resolve) => setImmediate(resolve));
        if (done) break;
        mock.timers.tick(25);
      }
      return await pending;
    } finally {
      mock.timers.reset();
    }
  }

  it("with a usable cached fallback the gate retries on the default ~9 s schedule and the cached answer is served", async () => {
    const cache: Cache = { busted: 0 };
    const service = await createService({}, { runtimeCache: cache });
    service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0)));
    const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
    // Warm: the caller-less gate and this caller's person record are cached.
    assert.equal(await callerLess(service), 200);
    assert.equal((await chat(service, token)).status, 200);
    await service.settle();
    // Overloaded Directory from here on; the caller is 31 s past the 30 s caller-less window but
    // its person record (5 min cap) and the shared gate (10 min cap) are the fallback.
    const object = directoryStub(service);
    let attempts = 0;
    object.gate = async () => {
      attempts++;
      throw new Error(OVERLOAD);
    };
    service.clock.now += 31_000;
    const response = await runWithFakeTimers(() => chat(service, token));
    assert.equal(response.status, 200, await response.clone().text());
    // default schedule: 200,400,800,1500,2500,3500 -> 6 retries, 7 attempts (the long schedule
    // would be 10 retries, 11 attempts).
    assert.equal(attempts, 7, "the gate read used the default ~9 s schedule because a fallback exists");
    await service.settle();
  });

  it("with no usable fallback the gate retries on the long 30 s schedule before failing, and the top-level GET retry runs it twice", async () => {
    const cache: Cache = { busted: 0 };
    const service = await createService({}, { runtimeCache: cache });
    const object = directoryStub(service);
    let attempts = 0;
    object.gate = async () => {
      attempts++;
      throw new Error(OVERLOAD);
    };
    // Cold isolate: nothing cached, so no fallback: the first attempt uses the long schedule
    // (10 retries, 11 attempts). GET /v1/plans is an idempotent read, so the ENG-1240 top-level
    // retry asks the route once more after the overload with the short ~9 s schedule (6 retries,
    // 7 attempts): 11 + 7 = 18 attempts.
    await assert.rejects(
      runWithFakeTimers(() => service.request("GET", "/v1/plans")),
      /overloaded|Directory/i,
    );
    assert.equal(attempts, 18, "the first attempt used the long 30 s schedule and the top-level retry the short ~9 s schedule");
  });
});
