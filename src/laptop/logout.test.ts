import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { logoutCommand, type LogoutDeps } from "./logout.js";

const DL_KEY = {
  key: "dl_sk_100_abcdefabcdef_" + "x".repeat(20),
  keyId: "abcdefabcdef",
  accountId: "100",
  plan: "plus",
  baseUrl: "https://api.dl.new/",
  anthropicBaseUrl: "https://api.dl.new/anthropic",
  savedAt: "2026-12-20T00:00:00.000Z",
};

function run(deps: LogoutDeps) {
  const out: string[] = [];
  const err: string[] = [];
  return logoutCommand({ out: (text) => out.push(text), err: (text) => err.push(text) }, { env: {}, timeoutMs: 50, ...deps }).then((code) => ({ code, out: out.join(""), err: err.join("") }));
}

describe("dl logout (ENG-883)", () => {
  it("revokes the local key on the service before forgetting it, and never prints it", async () => {
    const calls: Array<{ url: string; method: string | undefined; auth: string | null }> = [];
    let forgot = false;
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method, auth: new Headers(init.headers).get("authorization") });
      return new Response(JSON.stringify({ id: DL_KEY.keyId, revoked: true }), { status: 200 });
    };
    const result = await run({ dlKey: async () => DL_KEY, fetch, forget: async () => { forgot = true; } });
    assert.equal(result.code, 0);
    assert.deepEqual(calls, [{ url: "https://api.dl.new/v1/keys/self", method: "DELETE", auth: `Bearer ${DL_KEY.key}` }]);
    assert.equal(forgot, true);
    assert.match(result.out, /revoked/);
    assert.doesNotMatch(result.out, new RegExp(DL_KEY.key));
  });

  it("treats 401 invalid_key as already revoked (the key no longer works anyway)", async () => {
    let forgot = false;
    const fetch = async () => new Response(JSON.stringify({ error: { code: "invalid_key" } }), { status: 401 });
    const result = await run({ dlKey: async () => DL_KEY, fetch, forget: async () => { forgot = true; } });
    assert.equal(result.code, 0);
    assert.equal(forgot, true);
    assert.match(result.out, /revoked/);
  });

  it("treats 404 key_not_found as already revoked", async () => {
    let forgot = false;
    const fetch = async () => new Response(JSON.stringify({ error: { code: "key_not_found" } }), { status: 404 });
    const result = await run({ dlKey: async () => DL_KEY, fetch, forget: async () => { forgot = true; } });
    assert.equal(result.code, 0);
    assert.equal(forgot, true);
    assert.match(result.out, /revoked/);
  });

  it("does not treat 401 invalid_token from the old server as revoked", async () => {
    let forgot = false;
    const fetch = async () => new Response(JSON.stringify({ error: { code: "invalid_token" } }), { status: 401 });
    const result = await run({ dlKey: async () => DL_KEY, fetch, forget: async () => { forgot = true; } });
    assert.equal(result.code, 0);
    assert.equal(forgot, true);
    assert.match(result.out, /couldn't be reached/);
    assert.match(result.out, /https:\/\/dl\.new\/keys/);
    assert.doesNotMatch(result.out, /revoked/);
  });

  it("does not treat a 401 with a non-JSON body as revoked", async () => {
    let forgot = false;
    const fetch = async () => new Response("not json", { status: 401 });
    const result = await run({ dlKey: async () => DL_KEY, fetch, forget: async () => { forgot = true; } });
    assert.equal(result.code, 0);
    assert.equal(forgot, true);
    assert.match(result.out, /couldn't be reached/);
    assert.doesNotMatch(result.out, /revoked/);
  });

  it("still forgets the key when dl.new can't be reached, and says where to revoke it", async () => {
    let forgot = false;
    const fetch = async () => { throw new Error("network down"); };
    const result = await run({ dlKey: async () => DL_KEY, fetch, forget: async () => { forgot = true; } });
    assert.equal(result.code, 0);
    assert.equal(forgot, true);
    assert.match(result.out, /couldn't be reached/);
    assert.match(result.out, /https:\/\/dl\.new\/keys/);
    assert.doesNotMatch(result.out, /revoked/);
  });

  it("with no saved key: says so and makes no request", async () => {
    let called = false;
    const fetch = async () => { called = true; return new Response("{}", { status: 200 }); };
    const result = await run({ dlKey: async () => undefined, fetch, forget: async () => {} });
    assert.equal(result.code, 0);
    assert.equal(called, false);
    assert.match(result.out, /Not signed in/);
  });

  it("forgets an unclaimed try key without calling the service", async () => {
    let called = false;
    let forgot = false;
    const fetch = async () => { called = true; return new Response("{}", { status: 200 }); };
    const tryKey = { key: "dl_try_abcdefabcdef_secret", unclaimed: true, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" };
    const result = await run({ dlKey: async () => tryKey, fetch, forget: async () => { forgot = true; } });
    assert.equal(result.code, 0);
    assert.equal(called, false);
    assert.equal(forgot, true);
  });
});
