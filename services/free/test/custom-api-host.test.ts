import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode, MODEL, completion, luminalUsage } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { isCustomApiHost, parseCustomApiHosts, readFreeConfig } from "../src/config.js";
import { applyOverrides, parseSettingsUpdate, settingsView } from "../src/runtime-config.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";

/** app.ts pulled in after harness.js (its module hooks stub `cloudflare:workers` for app.ts's imports). */
const app = () => import("../src/app.js");

/**
 * ENG-1171: a customer's own API hostname (api.<customer-domain>, delivered by Cloudflare for
 * SaaS in the dl.new zone, so every path on it reaches this Worker). On a host in
 * `customApiHosts` only /v1/* and /anthropic/* are served (OPTIONS included); every other path
 * is a plain 404 `not_found`, and links built from the request use the service's own API origin
 * (`WEB_API_URL`'s origin, https://api.dl.new in prod), never the customer's domain. Nothing
 * changes on any other host, api.dl.new and api-staging.dl.new included.
 */

const CUSTOM_HOST = "api.example.com";
const CUSTOM_ORIGIN = `https://${CUSTOM_HOST}`;
const API_ORIGIN = "https://api.dl.new";
const VARS = { CUSTOM_API_HOSTS: ` ${CUSTOM_HOST.toUpperCase()} , not a host, bad_host, api.other.example ` };

/** The 404 a missing route gives on every other host: apiError(404, "not_found", "<METHOD> <path> isn't a route."). */
async function assertNotFound(response: Response, method: string, path: string, label: string): Promise<void> {
  const text = await response.text();
  assert.equal(response.status, 404, `${label}: ${text}`);
  const body = JSON.parse(text) as { error: { code: string; message: string } };
  assert.equal(body.error.code, "not_found", label);
  assert.equal(body.error.message, `${method} ${new URL(path, CUSTOM_ORIGIN).pathname} isn't a route.`, label);
}

describe("custom API hostnames (units)", () => {
  it("parses CUSTOM_API_HOSTS: trimmed, lowercased, deduplicated; invalid entries ignored", () => {
    assert.deepEqual(parseCustomApiHosts(` API.Example.COM , api.b.example , , api.example.com, evil.com/path, *.example.com, "api.example.com, bad_host, http://api.c.example.com, api.b.example.`), ["api.example.com", "api.b.example"]);
    assert.deepEqual(parseCustomApiHosts(undefined), []);
    assert.deepEqual(parseCustomApiHosts(""), []);
    assert.deepEqual(parseCustomApiHosts(", ,"), []);
    const base = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
    assert.deepEqual(readFreeConfig(base).customApiHosts, [], "empty by default");
    const config = readFreeConfig({ ...base, CUSTOM_API_HOSTS: ` ${CUSTOM_HOST.toUpperCase()} , not a host, bad_host, api.other.example ` });
    assert.deepEqual(config.customApiHosts, [CUSTOM_HOST, "api.other.example"], "a bad entry is ignored, not a ConfigError");
    assert.equal(isCustomApiHost("api.example.com"), true);
    for (const bad of ["API.example.com", " api.example.com", "api..example.com", "-api.example.com", "api.example.com-", "api.b.example.", "api example.com", "", `${"a".repeat(64)}.example.com`]) assert.equal(isCustomApiHost(bad), false, bad);
    assert.equal(isCustomApiHost("example"), true, "a single label matches the hostname rule");
  });

  it("is a runtime setting (admin config override) validated as lowercased hostnames", () => {
    const parsed = parseSettingsUpdate({ customApiHosts: ["api.example.com", "api.other.example"] });
    assert.deepEqual(parsed, { changes: [{ key: "customApiHosts", value: ["api.example.com", "api.other.example"] }] });
    for (const bad of ["api.example.com", ["API.example.com"], ["not a host"], ["bad_host"], ["api.example.com", " api.example.com"], [1], [""], Array.from({ length: 501 }, (_, i) => `h${i}.example.com`)]) {
      assert.ok("error" in parseSettingsUpdate({ customApiHosts: bad }), JSON.stringify(bad));
    }
    assert.deepEqual(parseSettingsUpdate({ customApiHosts: ["api.example.com", "api.example.com"] }), { changes: [{ key: "customApiHosts", value: ["api.example.com"] }] }, "duplicates collapse");
    const config = readFreeConfig({ OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) });
    assert.deepEqual(applyOverrides(config, { customApiHosts: ["api.example.com"] }).customApiHosts, ["api.example.com"]);
    assert.deepEqual(settingsView(config).customApiHosts, []);
  });

  it("classifies hosts exactly: only listed hosts are custom; api.dl.new and api-staging.dl.new are not", async () => {
    const { isCustomApiHostName, isCustomApiHostPath } = await app();
    assert.equal(isCustomApiHostName([CUSTOM_HOST], CUSTOM_HOST), true);
    assert.equal(isCustomApiHostName([CUSTOM_HOST], "API.EXAMPLE.COM"), true, "URL.hostname is lowercased");
    for (const host of ["api.dl.new", "api-staging.dl.new", "dl.new", "www.dl.new", "free.directionallylocal.com", "admin.directionallylocal.com", "staging.dl.new", "x.example.com"]) {
      assert.equal(isCustomApiHostName([CUSTOM_HOST], host), false, host);
    }
    assert.deepEqual(["/v1/plans", "/v1/models", "/v1/keys", "/anthropic/v1/messages", "/anthropic/v1/messages/"].map(isCustomApiHostPath), [true, true, true, true, true]);
    for (const path of ["/", "", "/v1/", "/v1", "/admin", "/admin/signin", "/admin/", "/web/plans", "/mcp", "/live", "/device", "/device/callback", "/health", "/email/stop", "/email-log", "/stats", "/v1/admin", "/v1/admin/", "/v1/admin/usage", "/v1/admin/config", "/anthropic", "/v10/x", "/v2/x"]) assert.equal(isCustomApiHostPath(path), false, path);
  });

  it("baseForRequest: custom host uses the API origin; other hosts keep today's rule", async () => {
    const { baseForRequest } = await app();
    const api = "https://api.dl.new/";
    assert.equal(baseForRequest(CUSTOM_ORIGIN, undefined, api, true), "https://api.dl.new", "custom host: webApiUrl's origin");
    assert.equal(baseForRequest(CUSTOM_ORIGIN, "https://free.example", api, true), "https://free.example", "PUBLIC_URL wins");
    assert.equal(baseForRequest(CUSTOM_ORIGIN, undefined, "https://api.staging.dl.new/", true), "https://api.staging.dl.new", "the configured API origin");
    assert.equal(baseForRequest(API_ORIGIN, undefined, api, false), "https://free.directionallylocal.com", "api.dl.new unchanged");
    assert.equal(baseForRequest("https://free.test", undefined, api, false), "https://free.test", "any other host unchanged");
    assert.equal(baseForRequest("https://dl.new", undefined, api, false), "https://dl.new");
    assert.equal(baseForRequest("https://admin.directionallylocal.com", undefined, api, false), "https://admin.directionallylocal.com");
    assert.equal(baseForRequest("https://x.pages.dev", undefined, api, false), "https://x.pages.dev");
  });
});

describe("a custom API host serves the API only (ENG-1171)", () => {
  it("answers /v1/* and /anthropic/* like api.dl.new and 404s every other path with the plain not_found body", async () => {
    const service = await createService(VARS);
    const plans = await service.request("GET", "/v1/plans", { origin: CUSTOM_ORIGIN });
    assert.equal(plans.status, 200, await plans.clone().text());
    assert.equal(plans.headers.get("access-control-allow-origin"), "*");
    assert.equal((await service.request("GET", "/v1/status", { origin: CUSTOM_ORIGIN })).status, 200);
    assert.equal((await service.request("GET", "/v1/speed", { origin: CUSTOM_ORIGIN })).status, 200);
    assert.equal((await service.request("GET", "/v1/providers", { origin: CUSTOM_ORIGIN })).status, 200);
    assert.equal((await service.request("OPTIONS", "/v1/plans", { origin: CUSTOM_ORIGIN })).status, 204, "CORS preflight untouched");
    assert.equal((await service.request("OPTIONS", "/v1/status", { origin: CUSTOM_ORIGIN })).status, 204);

    // Routes that exist only on free/admin hosts, and every non-API path: 404 not_found, never their route.
    for (const [method, path] of ([
      ["GET", "/"],
      ["GET", "/admin"],
      ["GET", "/admin/signin"],
      ["POST", "/admin/session"],
      ["GET", "/admin/config"],
      ["GET", "/v1/admin/usage"],
      ["GET", "/v1/admin/config"],
      ["POST", "/v1/admin/config"],
      ["GET", "/web/plans"],
      ["POST", "/web/session"],
      ["GET", "/mcp"],
      ["GET", "/live"],
      ["GET", "/device"],
      ["POST", "/device/consent"],
      ["GET", "/device/callback"],
      ["GET", "/health"],
      ["GET", "/email/stop"],
      ["GET", "/email-log"],
      ["GET", "/stats"],
      ["GET", "/v1"],
      ["GET", "/anthropic"],
      ["GET", "/v1/../admin"],
      ["GET", "/v1/../admin/config"],
      ["GET", "/v1/../web/plans"],
      ["GET", "/v1/..%2fadmin/config"],
    ] as Array<[string, string]>)) {
      const response = await service.request(method, path, { origin: CUSTOM_ORIGIN });
      await assertNotFound(response, method, path, `${method} ${path}`);
    }
    // Another listed host too, and a host not listed keeps today's behaviour.
    assert.equal((await service.request("GET", "/v1/plans", { origin: "https://api.other.example" })).status, 200);
    await assertNotFound(await service.request("GET", "/admin", { origin: "https://api.other.example" }), "GET", "/admin", "other custom host");
    assert.equal((await service.request("GET", "/health", { origin: "https://not.example.com" })).status, 200, "an unlisted host is unchanged");
    assert.equal((await service.request("GET", "/device", { origin: "https://not.example.com" })).status, 200);
  });

  it("still routes /v1/models, /v1/chat/completions and /anthropic/v1/messages to auth (401, not 404) without a key", async () => {
    const service = await createService(VARS);
    const models = await service.request("GET", "/v1/models", { origin: CUSTOM_ORIGIN });
    assert.equal(models.status, 401, await models.clone().text());
    assert.equal(await errorCode(models), "invalid_token");
    const chat = await service.request("POST", "/v1/chat/completions", { origin: CUSTOM_ORIGIN, body: { model: MODEL, messages: [{ role: "user", content: "hi" }] } });
    assert.equal(chat.status, 401, await chat.clone().text());
    assert.equal(await errorCode(chat), "invalid_token");
    const anthropic = await service.request("POST", "/anthropic/v1/messages", { origin: CUSTOM_ORIGIN, body: { model: MODEL, max_tokens: 16, messages: [{ role: "user", content: "hi" }] } });
    assert.equal(anthropic.status, 401, await anthropic.clone().text());
    assert.equal(await errorCode(anthropic), "invalid_token");
    assert.equal((await service.request("GET", "/v1/keys", { origin: CUSTOM_ORIGIN })).status, 401, "/v1/keys is routed too");
  });

  it("leaves api.dl.new, api-staging.dl.new and the other hosts as they are when customApiHosts is empty", async () => {
    const service = await createService({});
    assert.equal((await service.request("GET", "/v1/plans", { origin: API_ORIGIN })).status, 200);
    assert.equal((await service.request("GET", "/web/plans", { origin: API_ORIGIN })).status, 200, "api.dl.new/web/* is routed today and stays so");
    assert.equal((await service.request("GET", "/mcp", { origin: API_ORIGIN })).status, 405, "api.dl.new/mcp is routed today (GET isn't allowed there, not 404)");
    await assertNotFound(await service.request("GET", "/", { origin: API_ORIGIN }), "GET", "/", "api.dl.new / is not a Worker route today");
    assert.equal((await service.request("GET", "/health", { origin: "https://api-staging.dl.new" })).status, 200, "api-staging.dl.new is not restricted");
    assert.equal((await service.request("GET", "/health", { origin: "https://free.test" })).status, 200);
    assert.equal((await service.request("GET", "/admin/signin", { origin: "https://admin.directionallylocal.com" })).status, 302, "the admin console's sign-in starts GitHub OAuth as today");

    // The setting names custom hosts only: a host not listed in it is never restricted by it.
    const other = await createService({ CUSTOM_API_HOSTS: "api.customer.example" });
    assert.equal((await other.request("GET", "/web/plans", { origin: API_ORIGIN })).status, 200, "api.dl.new unchanged");
    assert.equal((await other.request("GET", "/health", { origin: "https://api-staging.dl.new" })).status, 200, "api-staging.dl.new unchanged");
    await assertNotFound(await other.request("GET", "/web/plans", { origin: "https://api.customer.example" }), "GET", "/web/plans", "listed host");
  });

  it("builds links from the service's own API origin on a custom host (device verification URI), never the customer's domain", async () => {
    const service = await createService(VARS);
    const code = await service.request("POST", "/v1/device/code", { origin: CUSTOM_ORIGIN, body: {} });
    assert.equal(code.status, 200, await code.clone().text());
    const body = (await code.json()) as { verification_uri: string; verification_uri_complete: string };
    assert.equal(body.verification_uri, "https://api.dl.new/device");
    assert.ok(body.verification_uri_complete.startsWith("https://api.dl.new/device?user_code="), body.verification_uri_complete);
    assert.doesNotMatch(JSON.stringify(body), /example\.com/, "the customer's domain never appears in links");

    // With WEB_API_URL moved (staging), the custom host's links follow its origin.
    const staging = await createService({ ...VARS, WEB_API_URL: "https://api.custom-api.test/" });
    const moved = (await (await staging.request("POST", "/v1/device/code", { origin: CUSTOM_ORIGIN, body: {} })).json()) as { verification_uri: string };
    assert.equal(moved.verification_uri, "https://api.custom-api.test/device");

    // api.dl.new keeps today's base (the service's web address, free.directionallylocal.com), and other hosts their own.
    const api = (await (await service.request("POST", "/v1/device/code", { origin: API_ORIGIN, body: {} })).json()) as { verification_uri: string };
    assert.equal(api.verification_uri, "https://free.directionallylocal.com/device");
    const local = (await (await service.request("POST", "/v1/device/code", { origin: "https://free.test", body: {} })).json()) as { verification_uri: string };
    assert.equal(local.verification_uri, "https://free.test/device");
  });

  it("follows an admin override: a host added by /admin/config becomes API-only, a cleared one goes back", async () => {
    const service = await createService({});
    const cookie = await adminCookie(service);
    const config = async () => {
      const response = await service.request("GET", "/admin/config", { headers: { cookie } });
      assert.equal(response.status, 200);
      return (await response.json()) as { effective: { customApiHosts: string[] }; env: { customApiHosts: string[] } };
    };
    const before = await config();
    assert.ok("customApiHosts" in before.effective && Array.isArray(before.effective.customApiHosts), "the admin config effective view includes customApiHosts");

    // Not listed: the host keeps today's behaviour.
    const host = "https://api.override.example";
    assert.equal((await service.request("GET", "/device", { origin: host })).status, 200);

    const set = await service.request("POST", "/admin/config", { headers: { cookie }, body: { customApiHosts: ["api.override.example"] } });
    assert.equal(set.status, 200, await set.clone().text());
    assert.deepEqual((await config()).effective.customApiHosts, ["api.override.example"]);
    const plans = await service.request("GET", "/v1/plans", { origin: host });
    assert.equal(plans.status, 200);
    await assertNotFound(await service.request("GET", "/admin", { origin: host }), "GET", "/admin", "override host");
    await assertNotFound(await service.request("GET", "/device", { origin: host }), "GET", "/device", "override host");
    const code = await service.request("POST", "/v1/device/code", { origin: host, body: {} });
    assert.equal(code.status, 200, await code.clone().text());
    assert.equal(((await code.json()) as { verification_uri: string }).verification_uri, "https://api.dl.new/device");

    // A bad value is refused and the host stays API-only.
    const bad = await service.request("POST", "/admin/config", { headers: { cookie }, body: { customApiHosts: ["API.override.example"] } });
    assert.equal(bad.status, 400, await bad.clone().text());
    await assertNotFound(await service.request("GET", "/admin", { origin: host }), "GET", "/admin", "after a refused update");

    // A first-party host named in the override is ignored: api.dl.new stays unrestricted and
    // makes no overrides() read before routing.
    const fp = await service.request("POST", "/admin/config", { headers: { cookie }, body: { customApiHosts: ["api.dl.new", "api.dl.example"] } });
    assert.equal(fp.status, 200, await fp.clone().text());
    const directory = service.directory() as { overrides: () => Promise<unknown> };
    const originalOverrides = directory.overrides;
    let overrideCalls = 0;
    directory.overrides = () => {
      overrideCalls += 1;
      return originalOverrides.call(directory);
    };
    try {
      assert.equal((await service.request("GET", "/v1/plans", { origin: API_ORIGIN })).status, 200, "api.dl.new stays unrestricted");
      assert.equal((await service.request("GET", "/web/plans", { origin: API_ORIGIN })).status, 200, "api.dl.new is not made API-only");
      assert.equal(overrideCalls, 0, "no Directory overrides() call before routing on a first-party host");
    } finally {
      directory.overrides = originalOverrides;
    }

    // Cleared (null): back to env (empty), so the host is unrestricted again.
    const clear = await service.request("POST", "/admin/config", { headers: { cookie }, body: { customApiHosts: null } });
    assert.equal(clear.status, 200, await clear.clone().text());
    assert.deepEqual((await config()).effective.customApiHosts, []);
    assert.equal((await service.request("GET", "/device", { origin: host })).status, 200);
  });

  it("a paid chat on a custom API host is gated per caller (planStackedUntil applies, as on api.dl.new)", async () => {
    const service = await createService({ ...PAID_VARS, DEEPINFRA_API_KEY: "k", DEEPINFRA_STATUS: "on", OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true", ...VARS });
    await service.signIn({ id: 100, login: "alice" });
    await service.account(100).applySubscription({ subscriptionId: "sub_100", state: "active", periodEnd: service.clock.now + 60 * 86_400_000, eventAt: 1, tier: "starter" });
    assert.equal(await service.account(100).setPlanTier("starter"), true);
    const fragment = await githubRoundTrip(service, { id: 100, login: "alice" }, "https://dl.new/signin");
    const web = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(web.status, 200, await web.clone().text());
    const token = ((await web.json()) as { token: string }).token;
    const made = await service.request("POST", "/web/api-keys", { token, body: { name: "cc" }, headers: DL });
    assert.equal(made.status, 201, await made.clone().text());
    const key = ((await made.json()) as { key: string }).key;
    const cookie = await adminCookie(service);
    const HY4 = "tencent/hy4.1-flash";
    const chatOn = (model: string, ip: string, origin = CUSTOM_ORIGIN) =>
      service.request("POST", "/v1/chat/completions", { token: key, origin, ip, body: { model, messages: [{ role: "user", content: "hello" }] } });

    // Spend 3M counted on DeepSeek and 2M on Hy4 on the custom host: 3M + 2M x 2/3 = 4.33M,
    // past Starter's 4,273,333 shared budget and under each per-model cap (3.97M / 6.41M).
    service.setLuminal(() => completion(luminalUsage(3_000_000, 0)));
    assert.equal((await chatOn(MODEL, "10.9.0.1")).status, 200);
    await service.settle();
    service.setDeepInfra(() => completion(luminalUsage(2_000_000, 0)));
    assert.equal((await chatOn(HY4, "10.9.0.2")).status, 200);
    await service.settle();

    // Unstacked: the shared budget is used up, so a small DeepSeek chat on the custom host is refused.
    service.setLuminal(() => completion(luminalUsage(100, 0)));
    const refused = await chatOn(MODEL, "10.9.0.3");
    assert.equal(refused.status, 402, await refused.clone().text());
    assert.equal(((await refused.json()) as { error: { reason?: string } }).error.reason, "budget");

    // Stack account 100 (per-model caps instead of the shared budget): the chat on the custom
    // host is accepted. A caller-less cached gate (runtime() before auth) would ignore
    // planStackedUntil and still refuse it.
    const stacked = await service.request("POST", "/admin/config", { headers: { cookie }, body: { planStackedUntil: { "100": "2027-01-05T19:33:00Z" } } });
    assert.equal(stacked.status, 200, await stacked.clone().text());
    const stackedChat = await chatOn(MODEL, "10.9.0.4");
    assert.equal(stackedChat.status, 200, await stackedChat.clone().text());
    await service.settle();
    const stackedApiChat = await chatOn(MODEL, "10.9.0.5", API_ORIGIN);
    assert.equal(stackedApiChat.status, 200, `${await stackedApiChat.clone().text()} (api.dl.new behaves the same)`);

    // Once the stacked moment has passed, the custom host refuses on the shared budget again.
    const past = await service.request("POST", "/admin/config", { headers: { cookie }, body: { planStackedUntil: { "100": "2026-01-01T00:00:00Z" } } });
    assert.equal(past.status, 200, await past.clone().text());
    const refusedAgain = await chatOn(MODEL, "10.9.0.6");
    assert.equal(refusedAgain.status, 402, await refusedAgain.clone().text());
    assert.equal(((await refusedAgain.json()) as { error: { reason?: string } }).error.reason, "budget");
  });

  it("api.dl.new with an override naming it makes no overrides() call before routing; api.dl.new is not restricted", async () => {
    const service = await createService({});
    const cookie = await adminCookie(service);
    const set = await service.request("POST", "/admin/config", { headers: { cookie }, body: { customApiHosts: ["api.dl.new", "api.dl.example"] } });
    assert.equal(set.status, 200, await set.clone().text());
    const directory = service.directory() as { overrides: () => Promise<unknown> };
    const original = directory.overrides;
    let calls = 0;
    directory.overrides = () => {
      calls += 1;
      return original.call(directory);
    };
    try {
      const plans = await service.request("GET", "/v1/plans", { origin: API_ORIGIN });
      assert.equal(plans.status, 200, await plans.clone().text());
      assert.equal(calls, 0, "no Directory overrides() call before routing on api.dl.new");
      assert.equal((await service.request("GET", "/web/plans", { origin: API_ORIGIN })).status, 200, "api.dl.new is not restricted by an override naming it");
    } finally {
      directory.overrides = original;
    }
    // A non-first-party host in the override is API-only; api.dl.new listed in it never is.
    await assertNotFound(await service.request("GET", "/health", { origin: "https://api.dl.example" }), "GET", "/health", "override host");
    assert.equal((await service.request("GET", "/health", { origin: API_ORIGIN })).status, 200, "api.dl.new /health unchanged");
  });

  it("api.dl.new still serves /v1/plans when overrides() throws (first-party host never reads overrides before routing)", async () => {
    const service = await createService({});
    const directory = service.directory() as { overrides: () => Promise<unknown> };
    const original = directory.overrides;
    directory.overrides = () => {
      throw new Error("overrides unavailable");
    };
    try {
      const plans = await service.request("GET", "/v1/plans", { origin: API_ORIGIN });
      assert.equal(plans.status, 200, await plans.clone().text());
    } finally {
      directory.overrides = original;
    }
  });

  it("a non-first-party host fails closed when overrides() throws; an unlisted host is unchanged when overrides() works", async () => {
    const service = await createService({});
    // Unlisted host with a working overrides(): unchanged, unrestricted.
    assert.equal((await service.request("GET", "/device", { origin: "https://api.notlisted.example" })).status, 200);
    assert.equal((await service.request("GET", "/admin", { origin: "https://api.notlisted.example" })).status, 401, "/admin routes to admin auth as today, not 404");
    const directory = service.directory() as { overrides: () => Promise<unknown> };
    const original = directory.overrides;
    directory.overrides = () => {
      throw new Error("overrides unavailable");
    };
    try {
      const host = "https://api.unknown.example";
      await assertNotFound(await service.request("GET", "/admin", { origin: host }), "GET", "/admin", "fail-closed host");
      const models = await service.request("GET", "/v1/models", { origin: host });
      assert.equal(models.status, 401, await models.clone().text());
      assert.equal(await errorCode(models), "invalid_token", "served to auth, not 404");
      const plans = await service.request("GET", "/v1/plans", { origin: host });
      assert.equal(plans.status, 200, await plans.clone().text());
      await assertNotFound(await service.request("GET", "/device", { origin: host }), "GET", "/device", "fail-closed host");
      // First-party hosts are unaffected even while overrides() throws.
      assert.equal((await service.request("GET", "/health", { origin: API_ORIGIN })).status, 200);
    } finally {
      directory.overrides = original;
    }
  });

  it("the SaaS CNAME target fallback.dl.new is always API-only, whatever customApiHosts says (ENG-1171 review)", async () => {
    const FALLBACK_ORIGIN = "https://fallback.dl.new";
    const variants: Array<Record<string, string>> = [{}, { CUSTOM_API_HOSTS: "dl-api.senna.works" }];
    for (const vars of variants) {
      const service = await createService(vars);
      assert.equal((await service.request("GET", "/v1/plans", { origin: FALLBACK_ORIGIN })).status, 200, "no list needed: /v1/plans 200");
      for (const [method, path] of [
        ["GET", "/admin"],
        ["GET", "/admin/signin"],
        ["GET", "/device"],
        ["GET", "/web/plans"],
        ["GET", "/"],
        ["GET", "/health"],
      ] as Array<[string, string]>) {
        await assertNotFound(await service.request(method, path, { origin: FALLBACK_ORIGIN }), method, path, "fallback.dl.new");
      }
      // Even an admin override listing it (or an unreadable overrides()) keeps it API-only, without any overrides read.
      const directory = service.directory() as { overrides: () => Promise<unknown> };
      const original = directory.overrides;
      let calls = 0;
      directory.overrides = () => {
        calls += 1;
        return original.call(directory);
      };
      try {
        assert.equal((await service.request("GET", "/v1/plans", { origin: FALLBACK_ORIGIN })).status, 200);
        await assertNotFound(await service.request("GET", "/admin", { origin: FALLBACK_ORIGIN }), "GET", "/admin", "fallback.dl.new");
        assert.equal(calls, 0, "no Directory overrides() call for fallback.dl.new");
      } finally {
        directory.overrides = original;
      }
    }
  });

  it("isFirstPartyApiHost: fallback.dl.new is not first-party, its siblings under *.dl.new are", async () => {
    // Load app.ts after the harness's cloudflare:workers hook is installed (createService above did that).
    await createService({});
    const { isFirstPartyApiHost } = await import("../src/app.js");
    const config = readFreeConfig({
      OPENROUTER_API_KEY: "sk-or-test",
      GITHUB_CLIENT_ID: "gh-client",
      GITHUB_CLIENT_SECRET: "gh-secret",
      TOKEN_SIGNING_KEY: "test-signing-key-0123456789abcdef",
      ADMIN_GITHUB_IDS: "1",
      WEB_API_URL: "https://api.dl.new/",
    });
    assert.equal(isFirstPartyApiHost("fallback.dl.new", config), false);
    assert.equal(isFirstPartyApiHost("FALLBACK.DL.NEW.", config), false);
    for (const host of ["api.dl.new", "api-staging.dl.new", "free.directionallylocal.com", "admin.directionallylocal.com", "dl.new", "www.dl.new", "staging.dl.new", "x.workers.dev", "localhost", "free.test"]) {
      assert.equal(isFirstPartyApiHost(host, config), true, host);
    }
    assert.equal(isFirstPartyApiHost("dl-api.senna.works", config), false);
  });
});
