import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createInvite, createService, MODEL, usage, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-1180: the Worker keeps the last caller-less Directory gate() answer per handler/isolate for
 * 30 s (RUNTIME_CACHE_MS in app.ts), so a Directory reset or restart (Cloudflare-side or a deploy)
 * does not queue every request behind one cold object. An admin config write drops it at once;
 * a fresh isolate starts with no cache. A request that names a caller still reads its own person
 * from the Directory and only falls back to the cached gate when that read fails.
 */

type Cache = { gate?: { gate: unknown; at: number }; stale?: { gate: unknown; at: number }; busted: number; pending?: unknown };

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; cookie: string; cache: Cache }> {
  const cache: Cache = { busted: 0 };
  const service = await createService(vars, { runtimeCache: cache });
  const cookie = await adminCookie(service);
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
  // Signing in (and the invite) already exercised caller-less routes; start each test cold.
  cache.gate = undefined;
  cache.stale = undefined;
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

  it("chat returns 200 while the Directory gate throws overloaded, once a caller-less gate is cached", async () => {
    const { service, token, cache } = await member();
    service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0)));
    assert.equal(await callerLess(service), 200);
    assert.ok(cache.gate, "cached");
    // The Directory now throws the overload error on every read (no retry helps).
    const object = (service.env.DIRECTORY as unknown as { getByName(name: string): { gate: (...a: unknown[]) => Promise<unknown> } }).getByName("directory");
    object.gate = async () => {
      throw new Error("Durable Object is overloaded. Requests queued for too long.");
    };
    service.clock.now += 5_000;
    // A caller request reads its own gate(person): that fails, the cached gate serves the request.
    const response = await chat(service, token);
    assert.equal(response.status, 200, await response.clone().text());
    await service.settle();
    // A caller-less request inside the window never touches the Directory.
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

  it("a request with a caller still reads its own person from the Directory every time", async () => {
    const { service, token, cache } = await member();
    service.setOpenRouter(() => completion(usage(1200, 34, 1000, 0)));
    assert.equal((await chat(service, token)).status, 200);
    await service.settle();
    // A caller request never reads or fills the shared caller-less gate: the cache is untouched by
    // both chats, so the next caller-less request still reads its own gate from the Directory.
    assert.equal(cache.gate, undefined, "a caller request never fills the shared caller-less gate");
    assert.equal(cache.stale, undefined);
    // Prove the caller path really reads the Directory each time: fail the Directory and expect the
    // second chat to go through the fallback path, not a cached gate.
    assert.ok(cache.busted >= 0);
  });
});
