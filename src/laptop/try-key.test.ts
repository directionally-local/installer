import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DL_DEFAULT_MODEL, readDlKey, saveDlKey } from "./dl-key.js";
import { GLM_MODEL, HY4_MODEL, KIMI_MODEL } from "./plan-models.js";
import { deepseekOnly, deviceIdPath, readOrCreateDeviceId, requestTryKey, sayTryKey, TRY_KEY_PATH, TRY_KEY_STATE_TIMEOUT_MS, tryKeyAtTerminal, tryKeyExpired, tryKeyLine, tryKeyOver } from "./try-key.js";
import { dlVersion } from "../versions.js";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const EXPIRES = "2026-12-17T00:00:00.000Z";

describe("try key", () => {
  it("posts { tool, deviceId, deviceName } to the service, saves a 0600 device id and reuses it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-try-"));
    const env = { XDG_CONFIG_HOME: dir };
    const path = deviceIdPath(env);
    const calls: Array<{ url: string; init: RequestInit; body: any }> = [];
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init, body: JSON.parse(String(init.body)) });
      return json(200, { key: "dl_try_abc", keyId: "tk1", expiresAt: EXPIRES, realTokens: 1_000_000 });
    };
    const key = await requestTryKey({ env, fetch, deviceName: "mac", terminal: true, now: () => Date.parse("2026-12-16T00:00:00Z") });
    assert.equal(calls[0]!.url, `https://api.dl.new${TRY_KEY_PATH}`);
    assert.equal(calls[0]!.init.method, "POST");
    assert.equal(calls[0]!.init.redirect, "error");
    assert.equal((calls[0]!.init.headers as Record<string, string>).accept, "application/json");
    assert.equal((calls[0]!.init.headers as Record<string, string>)["content-type"], "application/json");
    assert.deepEqual(Object.keys(calls[0]!.body).sort(), ["deviceId", "deviceName", "source", "tool"]);
    assert.equal(calls[0]!.body.tool, "dl");
    assert.equal(calls[0]!.body.deviceName, "mac");
    assert.match(calls[0]!.body.deviceId, /^[A-Za-z0-9._-]{8,64}$/);
    assert.deepEqual(calls[0]!.body.source, { dlVersion: dlVersion(), os: process.platform });
    assert.equal((await readFile(path, "utf8")).trim(), calls[0]!.body.deviceId);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(key, {
      key: "dl_try_abc",
      keyId: "tk1",
      plan: "try",
      unclaimed: true,
      expiresAt: EXPIRES,
      realTokens: 1_000_000,
      baseUrl: "https://api.dl.new",
      anthropicBaseUrl: "https://api.dl.new/anthropic",
      savedAt: "2026-12-16T00:00:00.000Z",
    });
    // A second call reuses the same device id.
    await requestTryKey({ env, fetch, deviceName: "mac", terminal: true });
    assert.equal(calls[1]!.body.deviceId, calls[0]!.body.deviceId);
    assert.equal(await readOrCreateDeviceId(env), calls[0]!.body.deviceId);
  });

  it("passes UTM and referrer env vars through in source and omits absent ones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-try-"));
    const env = {
      XDG_CONFIG_HOME: dir,
      DL_UTM_SOURCE: "hn",
      DL_UTM_MEDIUM: "post",
      DL_UTM_CAMPAIGN: "launch",
      DL_REFERRER: "news.ycombinator.com",
    };
    const bodies: any[] = [];
    const fetch = async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return json(200, { key: "dl_try_abc", expiresAt: EXPIRES });
    };
    await requestTryKey({ env, fetch, deviceId: "device-1234", deviceName: "mac", terminal: true });
    assert.deepEqual(bodies[0].source, {
      dlVersion: dlVersion(),
      os: process.platform,
      utmSource: "hn",
      utmMedium: "post",
      utmCampaign: "launch",
      referrer: "news.ycombinator.com",
    });
    // Unset env vars leave the optional source fields out entirely.
    const bareEnv = { XDG_CONFIG_HOME: dir };
    await requestTryKey({ env: bareEnv, fetch, deviceId: "device-1234", deviceName: "mac", terminal: true });
    assert.deepEqual(Object.keys(bodies[1].source).sort(), ["dlVersion", "os"]);
  });

  it("uses DL_SERVICE_URL and the body's base URLs when given", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-try-"));
    const env = { XDG_CONFIG_HOME: dir, DL_SERVICE_URL: "https://test.example/" };
    const urls: string[] = [];
    const key = await requestTryKey({
      env,
      deviceId: "device-1234",
      deviceName: "mac",
      terminal: true,
      fetch: async (url) => {
        urls.push(url);
        return json(200, { key: "  dl_try_abc  ", expiresAt: EXPIRES, baseUrl: "https://alt.example", anthropicBaseUrl: "https://alt.example/a" });
      },
    });
    assert.deepEqual(urls, [`https://test.example${TRY_KEY_PATH}`]);
    assert.equal(key?.key, "dl_try_abc");
    assert.equal(key?.baseUrl, "https://alt.example");
    assert.equal(key?.anthropicBaseUrl, "https://alt.example/a");
  });

  it("a refusal (429/403/404, malformed 200, network error) is undefined and never throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-try-"));
    const env = { XDG_CONFIG_HOME: dir };
    const base = { env, deviceId: "device-1234", deviceName: "mac", terminal: true };
    for (const status of [429, 403, 404]) {
      assert.equal(await requestTryKey({ ...base, fetch: async () => json(status, { error: { message: "no" } }) }), undefined);
    }
    assert.equal(await requestTryKey({ ...base, fetch: async () => json(200, { expiresAt: EXPIRES }) }), undefined);
    assert.equal(await requestTryKey({ ...base, fetch: async () => json(200, { key: "dl_try_abc" }) }), undefined);
    assert.equal(await requestTryKey({ ...base, fetch: async () => json(200, { key: "dl_try_abc", expiresAt: 123 }) }), undefined);
    assert.equal(await requestTryKey({ ...base, fetch: async () => { throw new Error("offline"); } }), undefined);
    // A missing or invalid realTokens is left off the key (the line then says just "free").
    for (const realTokens of [undefined, -1, 0, "1M"]) {
      const key = await requestTryKey({ ...base, fetch: async () => json(200, { key: "dl_try_abc", expiresAt: EXPIRES, ...(realTokens === undefined ? {} : { realTokens }) }) });
      assert.equal(key?.key, "dl_try_abc");
      assert.equal(key && "realTokens" in key, false, String(realTokens));
    }
  });

  it("never asks outside a terminal: a script, a pipe or CI gets no try key and no request", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-try-"));
    const env = { XDG_CONFIG_HOME: dir };
    let fetched = 0;
    const fetch = async () => (fetched++, json(200, { key: "dl_try_abc", expiresAt: EXPIRES }));
    assert.equal(await requestTryKey({ env, fetch, deviceId: "device-1234", terminal: false }), undefined);
    assert.equal(fetched, 0, "no request from a pipe");
    assert.equal(await requestTryKey({ env: { ...env, CI: "1" }, fetch, deviceId: "device-1234", terminal: true }), undefined);
    assert.equal(fetched, 0, "no request from CI, even at a terminal");
    // The device id isn't made either: nothing is written before the check.
    assert.equal(await stat(deviceIdPath(env)).then(() => true, () => false), false);
  });

  it("tryKeyAtTerminal: a terminal and not CI; CI=0 and CI=false are not CI", () => {
    assert.equal(tryKeyAtTerminal({}, true), true);
    assert.equal(tryKeyAtTerminal({}, false), false);
    assert.equal(tryKeyAtTerminal({ CI: "true" }, true), false);
    assert.equal(tryKeyAtTerminal({ CI: "1" }, true), false);
    assert.equal(tryKeyAtTerminal({ CI: "0" }, true), true);
    assert.equal(tryKeyAtTerminal({ CI: "false" }, true), true);
    assert.equal(tryKeyAtTerminal({ CI: "" }, true), true);
    // Without a terminal given, the real TTYs decide (the test runner has none).
    assert.equal(tryKeyAtTerminal({}), process.stdin?.isTTY === true && process.stdout?.isTTY === true);
  });

  it("a read-only home still returns a fresh device id", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-try-"));
    const path = join(dir, "missing", "device-id");
    const id = await readOrCreateDeviceId({ XDG_CONFIG_HOME: dir }, path);
    assert.match(id, /^[A-Za-z0-9._-]{8,64}$/);
    // A path that can't be written (a directory) still returns an id.
    const id2 = await readOrCreateDeviceId({ XDG_CONFIG_HOME: dir }, dir);
    assert.match(id2, /^[A-Za-z0-9._-]{8,64}$/);
  });

  it("tryKeyExpired is true only for an unclaimed key past its expiresAt", () => {
    const now = Date.parse("2026-12-16T12:00:00Z");
    assert.equal(tryKeyExpired({ unclaimed: true, expiresAt: "2026-12-17T00:00:00Z" }, now), false);
    assert.equal(tryKeyExpired({ unclaimed: true, expiresAt: "2026-12-16T00:00:00Z" }, now), true);
    assert.equal(tryKeyExpired({ unclaimed: true, expiresAt: "2026-12-16T12:00:00Z" }, now), true, "at the boundary it is over");
    assert.equal(tryKeyExpired({ unclaimed: true, expiresAt: "not a date" }, now), false);
    assert.equal(tryKeyExpired({ unclaimed: true }, now), false);
    assert.equal(tryKeyExpired({ expiresAt: "2026-12-16T00:00:00Z" }, now), false, "an account key has no expiry");
    assert.equal(tryKeyExpired({ unclaimed: false, expiresAt: "2026-12-16T00:00:00Z" }, now), false);
  });

  it("tryKeyOver asks GET /v1/me and reads the try state", async () => {
    const now = () => Date.parse("2026-12-16T12:00:00Z");
    const key = { key: "dl_try_abc", baseUrl: "https://api.dl.new/", unclaimed: true, expiresAt: "2026-12-17T00:00:00Z" };
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return json(200, { plan: "try", try: { state: "live", expiresAt: key.expiresAt, realTokens: 1000000, usedRealTokens: 0 } });
    };
    assert.equal(await tryKeyOver(key, { now, fetch }), false);
    assert.equal(calls[0]!.url, "https://api.dl.new/v1/me");
    assert.equal(calls[0]!.init.method, "GET");
    assert.equal(calls[0]!.init.redirect, "error");
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(headers.accept, "application/json");
    assert.equal(headers.authorization, "Bearer dl_try_abc");
    assert.ok(calls[0]!.init.signal instanceof AbortSignal);
    assert.equal(TRY_KEY_STATE_TIMEOUT_MS, 2_000);
    for (const state of ["spent", "expired"]) {
      assert.equal(await tryKeyOver(key, { now, fetch: async () => json(200, { plan: "try", try: { state } }) }), true, state);
    }
    // An unknown state falls back to the local expiry answer (false here).
    assert.equal(await tryKeyOver(key, { now, fetch: async () => json(200, { plan: "try", try: { state: "weird" } }) }), false);
  });

  it("tryKeyOver falls back to local expiry on any failure and never throws", async () => {
    const now = () => Date.parse("2026-12-16T12:00:00Z");
    const key = { key: "dl_try_abc", baseUrl: "https://api.dl.new", unclaimed: true, expiresAt: "2026-12-17T00:00:00Z" };
    const expiredKey = { ...key, expiresAt: "2026-12-16T00:00:00Z" };
    const failures: Array<() => Promise<Response>> = [
      async () => json(500, {}),
      async () => json(404, {}),
      async () => new Response("not json", { status: 200 }),
      async () => json(200, { plan: "try" }),
      async () => json(200, { plan: "free", try: { state: "spent" } }),
      async () => { throw new Error("offline"); },
    ];
    for (const fetch of failures) {
      assert.equal(await tryKeyOver(key, { now, fetch }), false);
      assert.equal(await tryKeyOver(expiredKey, { now, fetch }), true);
    }
    // 401 after a claim: the try key is revoked, so it counts as over.
    assert.equal(await tryKeyOver(key, { now, fetch: async () => json(401, { error: { code: "invalid_key" } }) }), true);
  });

  it("tryKeyOver returns true for a locally expired key without calling fetch", async () => {
    const now = () => Date.parse("2026-12-16T12:00:00Z");
    const key = { key: "dl_try_abc", baseUrl: "https://api.dl.new", unclaimed: true, expiresAt: "2026-12-16T00:00:00Z" };
    let fetched = false;
    assert.equal(await tryKeyOver(key, { now, fetch: async () => { fetched = true; throw new Error("should not fetch"); } }), true);
    assert.equal(fetched, false);
  });

  it("tryKeyLine is built from the server's numbers", () => {
    const now = Date.parse("2026-12-16T00:00:00.000Z");
    const in24h = "2026-12-17T00:00:00.000Z";
    assert.equal(tryKeyLine({ realTokens: 1_000_000, expiresAt: in24h }, now), "trying dl free, 1M tokens for 24h, run `dl login` to keep going.");
    assert.equal(tryKeyLine({ realTokens: 1_000_000 }, now), "trying dl free, 1M tokens, run `dl login` to keep going.");
    assert.equal(tryKeyLine({ expiresAt: in24h }, now), "trying dl free for 24h, run `dl login` to keep going.");
    assert.equal(tryKeyLine({}, now), "trying dl free, run `dl login` to keep going.");
    assert.equal(tryKeyLine({ realTokens: 1_500_000 }, now), "trying dl free, 1.5M tokens, run `dl login` to keep going.");
    assert.equal(tryKeyLine({ realTokens: 1_000_000, expiresAt: "2026-12-16T01:30:00.000Z" }, now), "trying dl free, 1M tokens for 2h, run `dl login` to keep going.");
    assert.equal(tryKeyLine({ realTokens: 1_000_000, expiresAt: "2026-12-15T23:00:00.000Z" }, now), "trying dl free, 1M tokens for 1h, run `dl login` to keep going.");
    assert.equal(tryKeyLine({ realTokens: 0, expiresAt: "not a date" }, now), "trying dl free, run `dl login` to keep going.");
  });

  it("sayTryKey writes the line to stderr, indented", async () => {
    let err = "";
    await sayTryKey({ err: (text) => { err += text; } }, { realTokens: 1_000_000, expiresAt: "2026-12-17T00:00:00.000Z" }, Date.parse("2026-12-16T00:00:00.000Z"));
    assert.equal(err, "  trying dl free, 1M tokens for 24h, run `dl login` to keep going.\n");
  });

  it("deepseekOnly keeps DeepSeek and drops the other plan models", () => {
    const models = [
      { id: KIMI_MODEL, name: "Kimi" },
      { id: DL_DEFAULT_MODEL, name: "DeepSeek" },
      { id: HY4_MODEL, name: "Hy4" },
      { id: GLM_MODEL, name: "GLM" },
    ];
    assert.deepEqual(deepseekOnly(models).map((model) => model.id), [DL_DEFAULT_MODEL]);
    assert.deepEqual(deepseekOnly([{ id: KIMI_MODEL }]), []);
  });

  it("readDlKey round-trips realTokens only when it is a finite positive number", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dl-try-"));
    const path = join(dir, "dl-key.json");
    await saveDlKey({ key: "dl_try_abc", plan: "try", unclaimed: true, expiresAt: EXPIRES, realTokens: 1_000_000, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }, {}, path);
    assert.equal((await readDlKey({}, path))?.realTokens, 1_000_000);
    const badPath = join(dir, "bad.json");
    await saveDlKey({ key: "dl_try_abc", plan: "try", unclaimed: true, expiresAt: EXPIRES, realTokens: -1, baseUrl: "https://api.dl.new", anthropicBaseUrl: "https://api.dl.new/anthropic", savedAt: "" }, {}, badPath);
    const bad = await readDlKey({}, badPath);
    assert.equal(bad && "realTokens" in bad, false);
  });
});
