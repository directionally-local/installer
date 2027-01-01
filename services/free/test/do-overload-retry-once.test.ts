import { describe, it } from "node:test";
import assert from "node:assert/strict";
// app.js imports cloudflare:workers, which the harness maps once it has loaded.
import { createInvite, createService, MODEL, type Service } from "./harness.js";

const { chatRetryAllowed } = await import("../src/app.js");

const OVERLOAD = "Durable Object is overloaded. Requests queued for too long.";
const RESET = "Durable Object reset because its code was updated";

type RuntimeCache = { gate?: unknown; stale?: unknown; busted: number; callers?: Map<number, unknown> };

/** A signed-in member on a fresh service; the Directory DO behind the handler takes injected faults. */
async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string; directory: Record<string, (...a: unknown[]) => Promise<unknown>>; cache: RuntimeCache }> {
  const cache: RuntimeCache = { busted: 0, callers: new Map() };
  const service = await createService({ DO_OVERLOAD_RETRY_MS: "0", ...vars }, { runtimeCache: cache });
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
  // Signing in warmed the isolate's runtime cache; start each test with a cold gate read.
  cache.gate = undefined;
  cache.stale = undefined;
  cache.callers?.clear();
  const directory = (service.env.DIRECTORY as unknown as { getByName(name: string): Record<string, (...a: unknown[]) => Promise<unknown>> }).getByName("directory");
  return { service, token, directory, cache };
}

async function usageOf(service: Service, token: string): Promise<{ models: Array<{ model: string; countedUsed: number; requests: number }> }> {
  const response = await service.request("GET", "/v1/usage", { token });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as { models: Array<{ model: string; countedUsed: number; requests: number }> };
}

async function harnessKey(service: Service, token: string): Promise<string> {
  const response = await service.request("POST", "/v1/harness-keys", { token, body: { harness: "claude-code" } });
  assert.equal(response.status, 201, await response.clone().text());
  return ((await response.json()) as { key: string }).key;
}

describe("ENG-1240 Directory DO overload retry once", () => {
  it("chatRetryAllowed accepts overload and reset only before sent/reserved", () => {
    assert.equal(chatRetryAllowed({ sent: false, reserved: false }, new Error(OVERLOAD)), true, "pre-upstream overload: retried once");
    assert.equal(chatRetryAllowed({ sent: false, reserved: false }, new Error(RESET)), true, "pre-upstream reset: retried once");
    assert.equal(chatRetryAllowed({ sent: true, reserved: false }, new Error(OVERLOAD)), false, "after an upstream byte: never re-sent upstream");
    assert.equal(chatRetryAllowed({ sent: false, reserved: true }, new Error(OVERLOAD)), false, "after the account reservation: never run again");
    assert.equal(chatRetryAllowed({ sent: true, reserved: false }, new Error(RESET)), false, "after an upstream byte: never re-sent upstream");
    assert.equal(chatRetryAllowed({ sent: false, reserved: true }, new Error(RESET)), false, "after the account reservation: never run again");
    assert.equal(chatRetryAllowed({ sent: false, reserved: false }, new Error("boom")), false);
  });

  it("GET /v1/models retries once when the Directory throws overload, then succeeds", async () => {
    const { service, token, directory } = await member();
    const realGate = directory.gate!.bind(directory);
    let gateCalls = 0;
    directory.gate = async (...args: unknown[]) => {
      gateCalls++;
      // DO_OVERLOAD_RETRY_MS "0" gives the gate read one retry of its own: two overloads
      // exhaust it, then the top-level idempotent-read retry asks the route again.
      if (gateCalls <= 2) throw new Error(OVERLOAD);
      return realGate(...args);
    };
    try {
      const response = await service.request("GET", "/v1/models", { token });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(gateCalls, 3, "two gate reads in the first run, one in the top-level retry");
    } finally {
      directory.gate = realGate;
    }
  });

  it("GET /v1/models still fails when the Directory throws overload every time (only one retry)", async () => {
    const { service, token, directory } = await member();
    const realGate = directory.gate!.bind(directory);
    let gateCalls = 0;
    directory.gate = async () => {
      gateCalls++;
      throw new Error(OVERLOAD);
    };
    try {
      await assert.rejects(service.request("GET", "/v1/models", { token }), /overloaded/);
      assert.equal(gateCalls, 4, "two gate reads per route attempt, two route attempts: one top-level retry only");
    } finally {
      directory.gate = realGate;
    }
  });

  it("POST /v1/chat/completions retries once on overload before reservation and succeeds", async () => {
    const { service, token, directory } = await member();
    const realGate = directory.gate!.bind(directory);
    let gateCalls = 0;
    directory.gate = async (...args: unknown[]) => {
      gateCalls++;
      if (gateCalls <= 2) throw new Error(OVERLOAD);
      return realGate(...args);
    };
    try {
      const response = await service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(gateCalls, 3, "two gate reads in the first run, one in the chat-level retry");
      assert.equal(service.calls.openRouter.length, 1, "the upstream was reached once");
      await service.settle();
      const usage = await usageOf(service, token);
      const row = usage.models.find((entry) => entry.model === MODEL);
      assert.ok(row, "the model has a usage row");
      assert.equal(row.countedUsed, 110, "the account was charged once (100 prompt + 10 completion)");
      assert.equal(row.requests, 1, "one request recorded");
    } finally {
      directory.gate = realGate;
    }
  });

  it("a non-chat POST route is NOT retried on overload", async () => {
    const { service, token, directory } = await member();
    const realGate = directory.gate!.bind(directory);
    let gateCalls = 0;
    directory.gate = async () => {
      gateCalls++;
      throw new Error(OVERLOAD);
    };
    try {
      await assert.rejects(service.request("POST", "/v1/invite/shown", { token, body: {} }), /overloaded/);
      assert.equal(gateCalls, 2, "only the gate read's own retry; the POST route is not asked again");
    } finally {
      directory.gate = realGate;
    }
  });

  it("POST /anthropic/v1/messages retries once on overload before reservation and succeeds", async () => {
    const { service, token, directory, cache } = await member();
    const key = await harnessKey(service, token);
    // Minting the harness key warmed the runtime cache; start the request with a cold gate read.
    cache.gate = undefined;
    cache.stale = undefined;
    cache.callers?.clear();
    const realGate = directory.gate!.bind(directory);
    let gateCalls = 0;
    directory.gate = async (...args: unknown[]) => {
      gateCalls++;
      if (gateCalls <= 2) throw new Error(OVERLOAD);
      return realGate(...args);
    };
    try {
      const response = await service.request("POST", "/anthropic/v1/messages", {
        token: key,
        headers: { "anthropic-version": "2023-06-01" },
        body: { model: "claude-sonnet-4-5", max_tokens: 1024, messages: [{ role: "user", content: "hello" }] },
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(gateCalls, 3, "two gate reads in the first run, one in the chat-level retry");
      assert.equal(service.calls.openRouter.length, 1, "the upstream was reached once");
      await service.settle();
      const usage = await usageOf(service, token);
      const row = usage.models.find((entry) => entry.model === MODEL);
      assert.ok(row, "the model has a usage row");
      assert.equal(row.countedUsed, 110, "the account was charged once (100 prompt + 10 completion)");
      assert.equal(row.requests, 1, "one request recorded");
    } finally {
      directory.gate = realGate;
    }
  });
});
