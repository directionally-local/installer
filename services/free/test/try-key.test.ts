import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { parseAccountId } from "../src/accounts.js";
import { cleanTrySource, parseTryKey, newTryKey, sameDigest, sha256Hex, tryNetworkRefusal, tryKeyState, carryCounted, trySettingsOf, isIpRule, parseIpRules } from "../src/try-key.js";
import { readFreeConfig } from "../src/config.js";
import { countedLimit } from "../src/plans.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-706: try dl with no sign-in. One unclaimed try key from POST /v1/try-keys: DeepSeek V4.1
 * Flash only, 1M real tokens (or the ~64K counted equivalent) in total, 24 hours, $20/day of
 * provider cost across all unclaimed keys, a few keys per network and device, datacenter
 * networks refused. Signed in later (cli-login with `tryKey`), the approving account takes the
 * key's usage over into this week's meter, once. Contract frozen 16 Dec 18:01 SGT.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const KIMI = "moonshotai/kimi-k3.1-pro";
const NOW = Date.UTC(2026, 11, 16, 9); // Wednesday 16 Dec 2026, 17:00 SGT
const VARS = { ...PAID_VARS, FREE_PLAN: "on", TRY_KEY_ON: "true", SPEED_PROBES: "false" };

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...VARS, ...vars }, { userEmail: true, email: true });
  service.clock.now = NOW;
  return service;
}

type Issued = { key: string; keyId: string; expiresAt: string; realTokens: number; model: string; baseUrl: string; anthropicBaseUrl: string };

async function issue(service: Service, body: Record<string, unknown> = { deviceId: "device-0101-aaaa", deviceName: "laptop", tool: "dl" }, options: { ip?: string; cf?: Record<string, unknown> } = {}): Promise<Response> {
  return service.request("POST", "/v1/try-keys", { body, ...(options.ip ? { ip: options.ip } : {}), ...(options.cf ? { cf: options.cf } : {}) });
}

async function issued(service: Service, body: Record<string, unknown> = { deviceId: "device-0101-aaaa" }, options: { ip?: string; cf?: Record<string, unknown> } = {}): Promise<Issued> {
  const response = await issue(service, body, options);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Issued;
}

/** A chat request on a try key; DeepSeek is served by Luminal in these tests (a fake). */
const chat = (service: Service, key: string, body: Record<string, unknown> = {}) =>
  service.request("POST", "/v1/chat/completions", { token: key, body: { model: MODEL, messages: [{ role: "user", content: "hello" }], ...body } });

async function errorOf(response: Response): Promise<{ code: string; message: string; signIn?: boolean; reason?: string; resetsAt?: string }> {
  const body = (await response.clone().json()) as { error: { code: string; message: string; signIn?: boolean; reason?: string; resetsAt?: string } };
  return body.error;
}

async function tryRow(service: Service, keyId: string): Promise<any> {
  return service.directory().tryKey(keyId);
}

/** The Directory's SQL, for asserting funnel row columns directly. */
const directoryDb = (service: Service): { prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>>; get(...args: unknown[]): Record<string, unknown> | undefined } } => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: any } }).state.db;

/** The key's /v1/me view. */
async function me(service: Service, key: string): Promise<any> {
  return (await (await service.request("GET", "/v1/me", { token: key })).json()) as any;
}

/** A GitHub sign-in that makes a Free account (the Free plan is on), as the web sign-in does. */
async function github(service: Service, user: { id: number; login: string; email?: string; createdAt?: string }) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  return service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
}

/** The CLI's half of a sign-in: start (carrying the try key), then the browser approves it. */
async function cliClaim(service: Service, tryKey: string, user: { id: number; login: string; email?: string }): Promise<{ start: any; poll: any; status: number }> {
  const started = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName: "laptop", tryKey } });
  assert.equal(started.status, 200, await started.clone().text());
  const start = (await started.json()) as any;
  const session = await github(service, user);
  assert.equal(session.status, 200, await session.clone().text());
  const token = ((await session.json()) as any).token as string;
  const approved = await service.request("POST", `/web/cli-login/${start.userCode}/approve`, { token, headers: DL });
  assert.equal(approved.status, 200, await approved.clone().text());
  const polled = await service.request("POST", "/v1/cli-login/poll", { body: { loginId: start.loginId } });
  assert.equal(polled.status, 200, await polled.clone().text());
  return { start, poll: await polled.json(), status: polled.status };
}

async function adminConfig(service: Service, body: Record<string, unknown>): Promise<void> {
  const response = await service.request("POST", "/admin/config", { headers: { cookie: await adminCookie(service) }, body });
  assert.equal(response.status, 200, await response.clone().text());
}

describe("try keys: the key itself", () => {
  it("makes dl_try_<12>_<43>, parses it, and compares secrets in constant time", async () => {
    const made = newTryKey();
    assert.match(made.key, /^dl_try_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(parseTryKey(made.key), { id: made.id, secret: made.secret });
    assert.equal(parseTryKey("dl_sk_abcdefghijkl_abcdefghijkl_" + "a".repeat(43)), undefined);
    assert.equal(sameDigest(await sha256Hex(made.key), await sha256Hex(made.key)), true);
    assert.equal(sameDigest(await sha256Hex(made.key), await sha256Hex(`${made.key}x`)), false);
  });

  it("counts the 1M real cap as ~64K counted at the plan mix, whichever comes first", () => {
    const config = readFreeConfig({ TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "i", GITHUB_CLIENT_SECRET: "s" });
    assert.equal(countedLimit(1_000_000, config.cachedTokenWeight), 64_100);
    const row = (counted: number, real: number) => ({ expires_at: NOW + HOUR, claimed_by: null, counted, real });
    assert.equal(tryKeyState(row(64_099, 999_999), 1_000_000, config.cachedTokenWeight, NOW), "live");
    assert.equal(tryKeyState(row(64_100, 10), 1_000_000, config.cachedTokenWeight, NOW), "spent", "the counted cap hit first (a no-cache burn)");
    assert.equal(tryKeyState(row(10, 1_000_000), 1_000_000, config.cachedTokenWeight, NOW), "spent", "the real cap hit first");
    assert.equal(tryKeyState({ ...row(10, 10), expires_at: NOW }, 1_000_000, config.cachedTokenWeight, NOW), "expired", "24h later");
    assert.equal(tryKeyState({ ...row(10, 10), claimed_by: 42 }, 1_000_000, config.cachedTokenWeight, NOW), "claimed");
    assert.equal(carryCounted({ counted: 70_000 }, 1_000_000, config.cachedTokenWeight), 64_100, "a claim carries at most the cap");
  });

  it("refuses datacenter networks by AS name, and the owner's blocked ranges", () => {
    assert.equal(tryNetworkRefusal("203.0.113.7", { asOrganization: "Hetzner Online GmbH" }, []), "datacenter");
    assert.equal(tryNetworkRefusal("203.0.113.7", { asOrganization: "Amazon.com, Inc." }, []), "datacenter");
    assert.equal(tryNetworkRefusal("203.0.113.7", { asOrganization: "DIGITALOCEAN-ASN" }, []), "datacenter");
    // Home connections whose AS name carries a cloud keyword (Ash, 16 Dec) are not datacenters;
    // the clouds themselves stay refused.
    assert.equal(tryNetworkRefusal("203.0.113.7", { asOrganization: "Google Fiber Inc." }, []), undefined);
    assert.equal(tryNetworkRefusal("203.0.113.7", { asOrganization: "Cloudflare WARP" }, []), undefined);
    assert.equal(tryNetworkRefusal("203.0.113.7", { asOrganization: "Google Cloud" }, []), "datacenter");
    assert.equal(tryNetworkRefusal("203.0.113.7", { asOrganization: "Cloudflare, Inc." }, []), "datacenter");
    assert.equal(tryNetworkRefusal("203.0.113.7", { asOrganization: "Comcast Cable Communications, LLC" }, []), undefined);
    assert.equal(tryNetworkRefusal("203.0.113.7", { asOrganization: "Colombia Telecomunicaciones" }, []), undefined, "a name containing 'colo' isn't a datacenter");
    assert.equal(tryNetworkRefusal("203.0.113.7", undefined, []), undefined, "no cf (not on Workers): not refused here");
    assert.equal(tryNetworkRefusal("185.220.101.1", { country: "T1", asOrganization: "Some ISP" }, []), "tor");
    assert.equal(tryNetworkRefusal("185.220.101.1", { country: "US", asOrganization: "Some ISP" }, []), undefined);
    assert.equal(tryNetworkRefusal("185.220.101.1", { country: "T1", asOrganization: "Cloudflare WARP" }, []), "tor", "Tor check comes first");
    assert.equal(tryNetworkRefusal("198.51.100.9", { asOrganization: "Some ISP" }, ["198.51.100.0/24"]), "blocked");
    assert.equal(tryNetworkRefusal("198.51.101.9", { asOrganization: "Some ISP" }, ["198.51.100.0/24"]), undefined);
    // Cloudflare WARP consumer egress (ENG-725): AS13335 on a published WARP range is a home
    // connection even though its AS name is "Cloudflare, Inc."; Cloudflare's datacenter ranges
    // and other ASNs stay refused.
    const warp = { asn: 13335, asOrganization: "Cloudflare, Inc.", country: "US" };
    assert.equal(tryNetworkRefusal("104.28.228.77", warp, []), undefined);
    assert.equal(tryNetworkRefusal("2a09:bac5:c82f:166e::23c:4e", warp, []), undefined);
    assert.equal(tryNetworkRefusal("104.29.1.2", warp, []), undefined);
    assert.equal(tryNetworkRefusal("2a09:bac6:8000::1", warp, []), undefined);
    assert.equal(tryNetworkRefusal("104.16.1.1", warp, []), "datacenter");
    assert.equal(tryNetworkRefusal("172.64.1.1", warp, []), "datacenter");
    assert.equal(tryNetworkRefusal("2606:4700::1", warp, []), "datacenter");
    assert.equal(tryNetworkRefusal("104.28.228.77", { asn: 64500, asOrganization: "Cloudflare, Inc." }, []), "datacenter");
    assert.equal(tryNetworkRefusal("104.28.228.77", { country: "T1", asn: 13335, asOrganization: "Cloudflare, Inc." }, []), "tor", "Tor check comes first");
    assert.equal(tryNetworkRefusal("104.28.228.77", warp, ["104.28.228.0/24"]), "blocked");
    assert.equal(isIpRule("10.0.0.0/8"), true);
    assert.equal(isIpRule("10.0.0.1"), true);
    assert.equal(isIpRule("10.0.0.0/33"), false);
    assert.deepEqual(parseIpRules([" 10.0.0.0/8 ", "192.168.1.1"]), ["10.0.0.0/8", "192.168.1.1"]);
    assert.throws(() => parseIpRules(["not-an-ip"]));
  });
});

describe("try keys: issuing (POST /v1/try-keys)", () => {
  it("is off by default: 403 try_disabled with the sign-in hint", async () => {
    const service = await world({ TRY_KEY_ON: "false" });
    const response = await issue(service);
    assert.equal(response.status, 403);
    const error = await errorOf(response);
    assert.equal(error.code, "try_disabled");
    assert.equal(error.signIn, true);
    // A try key issued while on stops working the moment the flag goes off (the kill switch).
    await adminConfig(service, { tryKeyOn: true });
    const key = await issued(service);
    await adminConfig(service, { tryKeyOn: false });
    const refused = await chat(service, key.key);
    assert.equal(refused.status, 403);
    assert.equal((await errorOf(refused)).code, "try_disabled");
  });

  it("issues a key for a device: the frozen contract's 200 body, and the row keeps only its hash", async () => {
    const service = await world();
    const response = await issue(service);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Issued;
    assert.match(body.key, /^dl_try_/);
    assert.match(body.keyId, /^[a-z0-9]{12}$/);
    assert.equal(body.expiresAt, new Date(NOW + 24 * HOUR).toISOString());
    assert.equal(body.realTokens, 1_000_000);
    assert.equal(body.model, MODEL);
    assert.ok(body.baseUrl.startsWith("https://"));
    assert.equal(body.anthropicBaseUrl, `${body.baseUrl}/anthropic`);
    const row = await tryRow(service, body.keyId);
    assert.equal(row.key_hash, await sha256Hex(body.key), "the secret is kept as its SHA-256 only");
    assert.equal(row.device_id, "device-0101-aaaa");
    assert.equal(row.device_name, "laptop");
    assert.equal(row.tool, "dl");
    assert.equal(row.hint, body.key.slice(-4));
    assert.equal(row.counted, 0);
    assert.equal(row.claimed_by, null);
  });

  it("refuses a bad or missing deviceId with 400 invalid_request", async () => {
    const service = await world();
    for (const body of [{}, { deviceId: "short" }, { deviceId: "has spaces in it" }, { deviceId: "device-0101-aaaa", tool: "Bad Tool" }]) {
      const response = await issue(service, body);
      assert.equal(response.status, 400, JSON.stringify(body));
      const error = await errorOf(response);
      assert.equal(error.code, "invalid_request");
      assert.equal(error.signIn, true);
    }
  });

  it("refuses a datacenter or blocked network with 403 try_datacenter_ip", async () => {
    const service = await world();
    const aws = await issue(service, undefined, { cf: { asOrganization: "Amazon.com, Inc." } });
    assert.equal(aws.status, 403);
    assert.equal((await errorOf(aws)).code, "try_datacenter_ip");
    await adminConfig(service, { tryKeyBlockedIps: ["203.0.113.0/24"] });
    const blocked = await issue(service);
    assert.equal(blocked.status, 403);
    const error = await errorOf(blocked);
    assert.equal(error.code, "try_datacenter_ip");
    assert.equal(error.reason, "blocked");
    // The test client's own address (203.0.113.7) is inside it; another network gets a key.
    assert.equal((await issue(service, { deviceId: "device-0202-bbbb" }, { ip: "198.51.100.20" })).status, 200);
  });

  it("issues to Cloudflare WARP consumer egress but refuses Cloudflare datacenter egress (ENG-725)", async () => {
    const service = await world();
    const warp = { asn: 13335, asOrganization: "Cloudflare, Inc.", country: "US" };
    const warp4 = await issue(service, { deviceId: "device-warp4-aaaa" }, { ip: "104.28.228.77", cf: warp });
    assert.equal(warp4.status, 200, await warp4.clone().text());
    const warp6 = await issue(service, { deviceId: "device-warp6-aaaa" }, { ip: "2a09:bac5:c82f:166e::23c:4e", cf: warp });
    assert.equal(warp6.status, 200, await warp6.clone().text());
    const datacenter = await issue(service, { deviceId: "device-cfdc-aaaa" }, { ip: "104.16.1.1", cf: warp });
    assert.equal(datacenter.status, 403);
    assert.equal((await errorOf(datacenter)).reason, "datacenter");
  });

  it("refuses Tor exit traffic with 403 try_datacenter_ip and counts it as tor", async () => {
    const service = await world();
    const response = await issue(service, undefined, { cf: { country: "T1", asOrganization: "Some ISP" } });
    assert.equal(response.status, 403);
    const error = await errorOf(response);
    assert.equal(error.code, "try_datacenter_ip");
    assert.equal(error.reason, "tor");
    assert.equal(error.signIn, true);
    const report = (await (await service.request("GET", `/admin/try-keys?since=${NOW - HOUR}&until=${NOW + HOUR}`, { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.equal(report.window.refused.tor, 1);
    assert.equal(report.window.issued, 0);
  });

  it("limits keys per network and per device", async () => {
    const service = await world({ TRY_KEY_PER_IP: "2", TRY_KEY_PER_DEVICE: "1" });
    assert.equal((await issue(service, { deviceId: "device-a1-aaaa" })).status, 200);
    assert.equal((await issue(service, { deviceId: "device-a2-aaaa" })).status, 200);
    const third = await issue(service, { deviceId: "device-a3-aaaa" });
    assert.equal(third.status, 429);
    const error = await errorOf(third);
    assert.equal(error.code, "try_source_limit");
    assert.equal(error.signIn, true);
    // Another network, same device: the device limit holds.
    const otherNet = await issue(service, { deviceId: "device-a1-aaaa" }, { ip: "198.51.100.30" });
    assert.equal(otherNet.status, 429);
    assert.equal((await errorOf(otherNet)).code, "try_source_limit");
    // Another network, a new device: a key.
    assert.equal((await issue(service, { deviceId: "device-b1-aaaa" }, { ip: "198.51.100.31" })).status, 200);
  });

  it("refuses new keys at the daily provider cost cap, with when it resets, and allows them the next UTC day", async () => {
    const service = await world();
    const key = await issued(service);
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    assert.equal((await chat(service, key.key)).status, 200);
    const report = (await (await service.request("GET", "/admin/try-keys", { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.ok(report.daySpendUsd > 0, "the attempt's provider cost is recorded");
    // Lower the day's cap under what was spent: the cap is read live, so the refusal is immediate.
    await adminConfig(service, { tryKeyDailyUsd: report.daySpendUsd / 2 });
    const refused = await issue(service, { deviceId: "device-0202-bbbb" });
    assert.equal(refused.status, 429);
    const error = await errorOf(refused);
    assert.equal(error.code, "try_daily_cap");
    assert.equal(error.signIn, true);
    assert.equal(error.resetsAt, new Date(Date.UTC(2026, 11, 17)).toISOString(), "resets at the next UTC midnight");
    // A live key stops serving too: the $20/day is a spend cap, not only an issue gate.
    const stopped = await chat(service, key.key);
    assert.equal(stopped.status, 402);
    const limitError = await errorOf(stopped);
    assert.equal(limitError.code, "try_limited");
    assert.equal(limitError.reason, "try_daily_cap");
    assert.match(limitError.message, /dl login/);
    // The next UTC day has its own cap (here, the default one).
    service.clock.now = NOW + DAY;
    assert.equal((await issue(service, { deviceId: "device-0303-cccc" })).status, 200);
  });

  it("shows the day's spend and live keys on GET /admin/try-keys", async () => {
    const service = await world();
    const key = await issued(service);
    service.setLuminal(() => completion(luminalUsage(1_000, 100, 0)));
    assert.equal((await chat(service, key.key)).status, 200);
    const response = await service.request("GET", "/admin/try-keys", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const report = (await response.json()) as any;
    assert.equal(report.day, "2026-12-16");
    assert.equal(report.dailyUsdCap, 20);
    assert.equal(report.issuedToday, 1);
    assert.equal(report.liveKeys, 1);
    assert.equal(report.settings.countedTokens, 64_100);
    assert.equal(report.keys[0].id, key.keyId);
    assert.equal(report.keys[0].state, "live");
    assert.equal(report.keys[0].requests, 1);
    assert.ok(report.keys[0].usd > 0);
    assert.equal(report.keys[0].hint, key.key.slice(-4), "the admin sees the hint, never the secret");
  });
});

describe("try keys: serving (/v1, /anthropic, /v1/models, /v1/me)", () => {
  it("serves DeepSeek on the normal route, counts real and counted tokens, and reports live in /v1/me", async () => {
    const service = await world();
    const key = await issued(service);
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    const response = await chat(service, key.key);
    assert.equal(response.status, 200, await response.clone().text());
    const row = await tryRow(service, key.keyId);
    assert.equal(row.real, 4_010, "prompt with cached, plus output");
    assert.equal(row.counted, 200 + 3_800 * 0.02 + 10, "as the plan meter counts: cached at 2%");
    assert.equal(row.requests, 1);
    assert.ok(row.first_request_at !== null);
    const view = await me(service, key.key);
    assert.equal(view.plan, "try");
    assert.deepEqual(view.try, { state: "live", expiresAt: new Date(NOW + 24 * HOUR).toISOString(), realTokens: 1_000_000, usedRealTokens: 4_010 });
    assert.deepEqual(view.models, [MODEL]);
    assert.equal("allowance" in view, false, "the minimal shape: no account fields");
    const listed = (await (await service.request("GET", "/v1/models", { token: key.key })).json()) as { data: Array<{ id: string }> };
    assert.deepEqual(listed.data.map((model) => model.id), [MODEL], "a try key lists DeepSeek only");
  });

  it("refuses any other model with 402 try_model_limited, and keeps serving DeepSeek", async () => {
    const service = await world();
    const key = await issued(service);
    for (const model of [KIMI, "gpt-6-luna", "tencent/hy4.1-flash"]) {
      const response = await chat(service, key.key, { model });
      assert.equal(response.status, 402, model);
      const error = await errorOf(response);
      assert.equal(error.code, "try_model_limited");
      assert.equal(error.signIn, true);
      assert.match(error.message, /dl login/);
    }
    assert.equal(service.calls.openrelay.length + service.calls.openai.length, 0, "nothing was sent for another model");
    assert.equal((await chat(service, key.key)).status, 200);
  });

  it("serves claude-* names on /anthropic (mapped to DeepSeek) and refuses Kimi there after mapping", async () => {
    const service = await world();
    const key = await issued(service);
    service.setLuminal(() => completion(luminalUsage(1_000, 10, 0)));
    const ask = (model: string) => service.request("POST", "/anthropic/v1/messages?beta=true", { headers: { "x-api-key": key.key }, body: { model, max_tokens: 256, messages: [{ role: "user", content: "hello" }] } });
    const sonnet = await ask("claude-sonnet-4-5");
    assert.equal(sonnet.status, 200, await sonnet.clone().text());
    const kimi = await ask(KIMI);
    assert.equal(kimi.status, 402, await kimi.clone().text());
    const body = (await kimi.json()) as any;
    assert.equal(body.error.code, "try_model_limited");
    assert.equal(body.error.signIn, true);
    const list = (await (await service.request("GET", "/anthropic/v1/models", { headers: { "x-api-key": key.key } })).json()) as any;
    assert.equal(list.data.length, 1);
    assert.equal(list.data[0].id, MODEL);
  });

  it("refuses harness keys with 403 try_unsupported", async () => {
    const service = await world();
    const key = await issued(service);
    const response = await service.request("POST", "/v1/harness-keys", { token: key.key, body: { harness: "claude-code" } });
    assert.equal(response.status, 403);
    const error = await errorOf(response);
    assert.equal(error.code, "try_unsupported");
    assert.equal(error.signIn, true);
  });

  it("refuses at 1M real tokens with 402 try_limited, and /v1/me still answers 200 with spent", async () => {
    const service = await world();
    const key = await issued(service);
    // A 1M-token prompt almost all cached: 1,000,500 real tokens (past 1M) but only ~21K counted,
    // so the real cap is the one that binds.
    service.setLuminal(() => completion(luminalUsage(1_000_000, 500, 999_500)));
    assert.equal((await chat(service, key.key)).status, 200);
    const view = await me(service, key.key);
    assert.equal(view.try.state, "spent");
    assert.equal(view.try.usedRealTokens, 1_000_500);
    const again = await chat(service, key.key);
    assert.equal(again.status, 402);
    const error = await errorOf(again);
    assert.equal(error.code, "try_limited");
    assert.equal(error.reason, "try_spent");
    assert.equal(error.signIn, true);
    assert.match(error.message, /dl login/);
    assert.match(error.message, /carries over/);
  });

  it("refuses at the counted cap first when the cache is cold", async () => {
    const service = await world();
    const key = await issued(service);
    // No cache at all: 100K prompt + 1K output per request, 100K counted each: 64 requests is 6.4M real (under 1M? no) ...
    // 70K counted is the cap: one 70K uncached prompt is past it while the real tokens stay far below 1M.
    service.setLuminal(() => completion(luminalUsage(70_000, 100, 0)));
    const first = await chat(service, key.key);
    assert.equal(first.status, 200, "the first request goes through and takes the key past the counted cap");
    const row = await tryRow(service, key.keyId);
    assert.ok(row.counted >= 64_100 && row.real < 1_000_000, JSON.stringify(row));
    const second = await chat(service, key.key);
    assert.equal(second.status, 402);
    assert.equal((await errorOf(second)).reason, "try_spent");
  });

  it("dies at 24 hours: 402 try_limited (expired), /v1/me says expired, and a new key works", async () => {
    const service = await world();
    const key = await issued(service);
    service.clock.now = NOW + 24 * HOUR + 1;
    const response = await chat(service, key.key);
    assert.equal(response.status, 402);
    const error = await errorOf(response);
    assert.equal(error.code, "try_limited");
    assert.equal(error.reason, "try_expired");
    assert.equal(error.signIn, true);
    assert.equal((await me(service, key.key)).try.state, "expired");
    assert.equal((await issue(service, { deviceId: "device-0202-bbbb" })).status, 200, "another device, another day's key");
  });

  it("refuses an unknown key like a bad API key", async () => {
    const service = await world();
    const bogus = newTryKey();
    for (const path of ["/v1/chat/completions", "/v1/me", "/v1/models"]) {
      const response = path === "/v1/chat/completions" ? await chat(service, bogus.key) : await service.request("GET", path, { token: bogus.key });
      assert.equal(response.status, 401, path);
      assert.equal((await errorOf(response)).code, "invalid_token");
    }
  });
});

describe("try keys: claiming at sign-in", () => {
  it("carries the trial usage into the account's Free week, once, and revokes the try key", async () => {
    const service = await world();
    const key = await issued(service);
    service.setLuminal(() => completion(luminalUsage(300_000, 200, 290_000)));
    assert.equal((await chat(service, key.key)).status, 200);
    const trialRow = await tryRow(service, key.keyId);
    const { poll } = await cliClaim(service, key.key, { id: 9101, login: "claimer" });
    assert.equal(poll.tryClaim, "claimed");
    assert.match(poll.key, /^dl_sk_/);
    // The approver's account took the key's week over: counted and real tokens in its DeepSeek meter.
    const accountNumber = parseAccountId(poll.accountId)!;
    const meters = await service.account(accountNumber).meters(service.clock.now);
    const deepseek = meters.models.find((row: { model: string }) => row.model === MODEL)!;
    assert.equal(deepseek.counted, trialRow.counted, "counted carries over");
    assert.equal(deepseek.prompt, 300_000);
    assert.equal(deepseek.output, 200);
    // The try key is dead: 401 try_claimed with the restart line (Ash's addition), no sign-in hint.
    const refused = await chat(service, key.key);
    assert.equal(refused.status, 401);
    const error = (await refused.json()) as any;
    assert.equal(error.error.code, "try_claimed");
    assert.equal(error.error.signIn, false);
    assert.match(error.error.message, /restart dl/);
    // The account key works, and the Free week starts where the try left off.
    assert.equal((await chat(service, poll.key)).status, 200);
    const claimed = await tryRow(service, key.keyId);
    assert.equal(claimed.claimed_by, accountNumber);
    assert.equal(claimed.carried_counted, trialRow.counted);
  });

  it("retries a carry that failed after the claim on the next poll, once (Ash follow-up)", async () => {
    const service = await world();
    const key = await issued(service);
    service.setLuminal(() => completion(luminalUsage(300_000, 200, 290_000)));
    assert.equal((await chat(service, key.key)).status, 200);
    const trialRow = await tryRow(service, key.keyId);
    // The browser approves while the account's meter can't be reached: the key is claimed, the
    // carry fails and is left for the next poll.
    const started = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", deviceName: "laptop", tryKey: key.key } });
    assert.equal(started.status, 200, await started.clone().text());
    const start = (await started.json()) as any;
    const session = await github(service, { id: 9107, login: "retry" });
    assert.equal(session.status, 200, await session.clone().text());
    const sessionBody = (await session.json()) as any;
    const token = sessionBody.token as string;
    const accountNumber = parseAccountId(sessionBody.account.accountId)!;
    const stub = service.account(accountNumber);
    const originalCarry = stub.carryTryUsage;
    stub.carryTryUsage = async () => {
      throw new Error("carry failed");
    };
    try {
      const approved = await service.request("POST", `/web/cli-login/${start.userCode}/approve`, { token, headers: DL });
      assert.equal(approved.status, 200, await approved.clone().text());
      const polled = await service.request("POST", "/v1/cli-login/poll", { body: { loginId: start.loginId } });
      assert.equal(polled.status, 200, await polled.clone().text());
      const poll = (await polled.json()) as any;
      assert.equal(poll.tryClaim, "claimed", "the login succeeds and the key is claimed");
    } finally {
      stub.carryTryUsage = originalCarry;
    }
    const claimed = await tryRow(service, key.keyId);
    assert.equal(claimed.claimed_by, accountNumber, "the key is claimed");
    assert.equal(claimed.carried_at, null, "the carry is still pending");
    const countedOf = async () => {
      const meters = await service.account(accountNumber).meters(service.clock.now);
      return (meters.models.find((row: { model: string }) => row.model === MODEL)?.counted ?? 0) as number;
    };
    assert.equal(await countedOf(), 0, "nothing moved while the carry was failing");
    // The next cli-login poll for the same account retries the pending carry and moves the usage in.
    const plain = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl" } });
    const plainStart = (await plain.json()) as any;
    assert.equal((await service.request("POST", `/web/cli-login/${plainStart.userCode}/approve`, { token, headers: DL })).status, 200);
    const retried = await service.request("POST", "/v1/cli-login/poll", { body: { loginId: plainStart.loginId } });
    assert.equal(retried.status, 200, await retried.clone().text());
    const meters = await service.account(accountNumber).meters(service.clock.now);
    const deepseek = meters.models.find((row: { model: string }) => row.model === MODEL)!;
    assert.equal(deepseek.counted, trialRow.counted, "the usage landed after the retry");
    assert.equal(deepseek.prompt, 300_000);
    assert.equal(deepseek.output, 200);
    assert.ok((await tryRow(service, key.keyId)).carried_at !== null, "the carry is marked done");
    // A further poll, and a direct second carry of the same key, add nothing.
    const again = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl" } });
    const againStart = (await again.json()) as any;
    assert.equal((await service.request("POST", `/web/cli-login/${againStart.userCode}/approve`, { token, headers: DL })).status, 200);
    assert.equal((await service.request("POST", "/v1/cli-login/poll", { body: { loginId: againStart.loginId } })).status, 200);
    assert.equal(await service.account(accountNumber).carryTryUsage({ keyId: key.keyId, counted: trialRow.counted, prompt: 300_000, cached: 290_000, output: 200, now: service.clock.now }), false, "same key id: no-op");
    assert.equal(await countedOf(), trialRow.counted, "one carry only");
  });

  it("adds nothing on a second claim of the same key, and a login that carried no try key gets no tryClaim", async () => {
    const service = await world();
    const key = await issued(service);
    service.setLuminal(() => completion(luminalUsage(10_000, 500, 0)));
    assert.equal((await chat(service, key.key)).status, 200);
    const first = await cliClaim(service, key.key, { id: 9102, login: "once" });
    assert.equal(first.poll.tryClaim, "claimed");
    const accountNumber = parseAccountId(first.poll.accountId)!;
    const before = await service.account(accountNumber).meters(service.clock.now);
    const second = await cliClaim(service, key.key, { id: 9103, login: "twice" });
    assert.equal(second.poll.tryClaim, "refused", "already claimed: nothing moves");
    const after = await service.account(accountNumber).meters(service.clock.now);
    const counted = (snapshot: any) => snapshot.models.find((row: { model: string }) => row.model === MODEL)?.counted ?? 0;
    assert.equal(counted(after), counted(before), "the same key claimed twice adds nothing");
    const plain = await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl" } });
    const start = (await plain.json()) as any;
    const session = await github(service, { id: 9104, login: "notry" });
    const token = ((await session.json()) as any).token as string;
    assert.equal((await service.request("POST", `/web/cli-login/${start.userCode}/approve`, { token, headers: DL })).status, 200);
    const poll = (await (await service.request("POST", "/v1/cli-login/poll", { body: { loginId: start.loginId } })).json()) as any;
    assert.equal("tryClaim" in poll, false, "no tryKey in the start: no tryClaim in the poll");
  });

  it("leaves the key unclaimed for an ineligible account, and a refused claim never fails the login", async () => {
    const service = await world();
    const key = await issued(service);
    const settings = trySettingsOf(readFreeConfig(service.env as never));
    // Directly at the claim: an ineligible account (blocked, too young) attaches nothing.
    const refused = await service.directory().claimTry({ keyHash: await sha256Hex(key.key), account: 4242, eligible: false, settings, cachedTokenWeight: 0.02, now: NOW });
    assert.deepEqual(refused, { claimed: false, reason: "ineligible" });
    assert.equal((await me(service, key.key)).try.state, "live", "still unclaimed and usable until its 24h");
    const row = await tryRow(service, key.keyId);
    assert.equal(row.claimed_by, null);
    assert.equal(row.carried_counted, null);
  });

  it("ignores an unknown try key in the start: the login still succeeds, tryClaim refused", async () => {
    const service = await world();
    const started = (await (await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", tryKey: newTryKey().key } })).json()) as any;
    const session = await github(service, { id: 9106, login: "stale" });
    const token = ((await session.json()) as any).token as string;
    assert.equal((await service.request("POST", `/web/cli-login/${started.userCode}/approve`, { token, headers: DL })).status, 200);
    const poll = (await (await service.request("POST", "/v1/cli-login/poll", { body: { loginId: started.loginId } })).json()) as any;
    assert.match(poll.key, /^dl_sk_/);
    assert.equal(poll.tryClaim, "refused");
  });
});

describe("try keys: the funnel", () => {
  it("counts issued, first request, cap hit, expired and claimed", async () => {
    const service = await world();
    const key = await issued(service);
    service.setLuminal(() => completion(luminalUsage(70_000, 1, 0)));
    assert.equal((await chat(service, key.key)).status, 200);
    await me(service, key.key);
    // ENG-1156: /admin/funnel reads at most the last 24h ending at until, so land the expiry
    // exactly 24h after issue (tryKeyHours = 24) and read [NOW - HOUR, NOW + 24h]: the clamp puts
    // since at NOW and both the issue and the expiry fall inside it.
    service.clock.now = NOW + 24 * HOUR;
    await me(service, key.key);
    const report = await (await service.request("GET", `/admin/funnel?since=${NOW - HOUR}&until=${service.clock.now}`, { headers: { cookie: await adminCookie(service) } })).json() as any;
    assert.equal(report.events.try_issued.count, 1);
    assert.equal(report.events.try_first_request.count, 1);
    assert.equal(report.events.try_hit_cap.count, 1);
    assert.equal(report.events.try_expired.count, 1);
    assert.equal(report.events.try_claimed.count, 0);
  });

  it("records every refused issue by reason (try_refused) and reports the window on /admin/try-keys", async () => {
    const service = await world({ TRY_KEY_PER_IP: "2", TRY_KEY_PER_DEVICE: "1" });
    // Datacenter and owner-blocked networks.
    assert.equal((await issue(service, { deviceId: "device-dc-aaaa" }, { cf: { asOrganization: "Amazon.com, Inc." } })).status, 403);
    await adminConfig(service, { tryKeyBlockedIps: ["203.0.113.0/24"] });
    assert.equal((await issue(service, { deviceId: "device-bl-aaaa" })).status, 403);
    await adminConfig(service, { tryKeyBlockedIps: [] });
    // One key from 203.0.113.7 (default test IP), then the device limit on the same device.
    const first = await issued(service, { deviceId: "device-ip-aaaa" });
    const sameDevice = await issue(service, { deviceId: "device-ip-aaaa" }, { ip: "198.51.100.30" });
    assert.equal(sameDevice.status, 429);
    // A second key from the same network, then the per-IP limit on a third.
    await issued(service, { deviceId: "device-ip-bbbb" });
    const third = await issue(service, { deviceId: "device-ip-cccc" });
    assert.equal(third.status, 429);
    assert.equal((await errorOf(third)).code, "try_source_limit");
    // The daily cost cap.
    await adminConfig(service, { tryKeyDailyUsd: 0 });
    const capped = await issue(service, { deviceId: "device-cap-dd" }, { ip: "198.51.100.40" });
    assert.equal(capped.status, 429);
    assert.equal((await errorOf(capped)).code, "try_daily_cap");
    const funnel = await (await service.request("GET", `/admin/funnel?since=${NOW - HOUR}&until=${NOW + HOUR}`, { headers: { cookie: await adminCookie(service) } })).json() as any;
    assert.equal(funnel.events.try_refused.count, 5);
    assert.equal(funnel.events.try_issued.count, 2);
    const report = await (await service.request("GET", `/admin/try-keys?since=${NOW - HOUR}&until=${NOW + HOUR}`, { headers: { cookie: await adminCookie(service) } })).json() as any;
    assert.equal(report.window.issued, 2);
    assert.equal(report.window.distinctDevices, 2);
    assert.deepEqual(report.window.refused, { datacenter: 1, blocked: 1, tor: 0, ip: 1, device: 1, daily_cap: 1 });
    assert.deepEqual(report.window.internal, { issued: 0, distinctDevices: 0, firstRequest: 0, hitCap: 0, expired: 0, claimed: 0 });
    assert.ok(report.keys.some((row: any) => row.id === first.keyId));
    // The window is required in pairs and ordered.
    const bad = await service.request("GET", `/admin/try-keys?since=${NOW + HOUR}&until=${NOW}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(bad.status, 400);
    assert.equal((await service.request("GET", `/admin/try-keys?since=${NOW}`, { headers: { cookie: await adminCookie(service) } })).status, 400);
  });

  it("splits internal test devices out of the window and lists claimed accounts (ENG-723)", async () => {
    const service = await world();
    await adminConfig(service, { tryKeyInternalDevices: ["device-test-aaaa"] });
    const test = await issued(service, { deviceId: "device-test-aaaa", deviceName: "kai-warp-check" });
    const real = await issued(service, { deviceId: "device-real-bbbb", deviceName: "laptop" });
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    assert.equal((await chat(service, test.key)).status, 200);
    assert.equal((await chat(service, real.key)).status, 200);
    const { poll } = await cliClaim(service, real.key, { id: 9108, login: "trypayer" });
    assert.equal(poll.tryClaim, "claimed");
    const report = await (await service.request("GET", `/admin/try-keys?since=${NOW - HOUR}&until=${NOW + HOUR}`, { headers: { cookie: await adminCookie(service) } })).json() as any;
    assert.equal(report.window.issued, 1, "the internal test device is not a user");
    assert.equal(report.window.distinctDevices, 1);
    assert.equal(report.window.internal.issued, 1, "the internal key is counted apart");
    assert.equal(report.window.internal.distinctDevices, 1);
    assert.equal(report.window.internal.firstRequest, 1);
    assert.equal(report.window.firstRequest, 1);
    assert.equal(report.window.claimed, 1);
    assert.equal(report.window.internal.claimed, 0);
    assert.deepEqual(report.claimedAccounts, [poll.accountId]);
    // The internal list matches a device name too, and is shown in the report settings.
    await adminConfig(service, { tryKeyInternalDevices: ["kai-warp-check"] });
    const byName = await (await service.request("GET", `/admin/try-keys?since=${NOW - HOUR}&until=${NOW + HOUR}`, { headers: { cookie: await adminCookie(service) } })).json() as any;
    assert.equal(byName.window.internal.issued, 1);
    assert.equal(byName.window.issued, 1);
  });

  it("stores the key's source on the row and shows it on GET /admin/try-keys (ENG-935)", async () => {
    const service = await world();
    const key = await issued(
      service,
      {
        deviceId: "device-src-aaaa",
        source: {
          utmSource: "HN",
          utmMedium: "Post",
          utmCampaign: "Launch",
          utmContent: "Hero",
          referrer: "www.Example.com",
          dlVersion: "1.2.3",
          os: "darwin",
        },
      },
      { cf: { country: "US" } },
    );
    const row = await tryRow(service, key.keyId);
    assert.equal(row.utm_source, "hn");
    assert.equal(row.utm_medium, "post");
    assert.equal(row.utm_campaign, "launch");
    assert.equal(row.utm_content, "hero");
    assert.equal(row.referrer, "example.com");
    assert.equal(row.dl_version, "1.2.3");
    assert.equal(row.os, "darwin");
    assert.equal(row.country, "US");
    const report = (await (await service.request("GET", "/admin/try-keys", { headers: { cookie: await adminCookie(service) } })).json()) as any;
    const listed = report.keys.find((entry: any) => entry.id === key.keyId);
    assert.deepEqual(listed.source, {
      utmSource: "hn",
      utmMedium: "post",
      utmCampaign: "launch",
      utmContent: "hero",
      referrer: "example.com",
      dlVersion: "1.2.3",
      os: "darwin",
      country: "US",
    });
  });

  it("stores the first-party visitor id from source.visitorId on the row and the try_issued row, and claims it onto the account (ENG-988)", async () => {
    const service = await world();
    const VID = "3f2b9c1e-7a4d-4e2a-9b6c-1d8f5a0c2e11";
    const key = await issued(service, { deviceId: "device-vis-aaaa", source: { visitorId: VID, utmSource: "blog" } });
    assert.equal((await tryRow(service, key.keyId)).visitor_id, VID);
    const issuedRow = (await directoryDb(service).prepare("SELECT visitor, props FROM funnel_events WHERE event = 'try_issued'").get()) as any;
    assert.equal(issuedRow.visitor, VID);
    // A bad visitor id is dropped, the rest of the source kept.
    const other = await issued(service, { deviceId: "device-vis-bbbb", source: { visitorId: "bad id!", utmSource: "blog" } });
    assert.equal((await tryRow(service, other.keyId)).visitor_id, null);
    // Claiming the key puts the visitor id on the try_claimed row and on the account.
    const first = await service.request("POST", "/v1/chat/completions", { token: key.key, body: { model: MODEL, messages: [{ role: "user", content: "hi" }] }, headers: { "user-agent": "claude-cli/2.1 (external, cli)" } });
    assert.equal(first.status, 200, await first.clone().text());
    const started = (await (await service.request("POST", "/v1/cli-login/start", { body: { tool: "dl", tryKey: key.key } })).json()) as any;
    const fragment = await githubRoundTrip(service, { id: 8200, login: "visclaim", email: "visclaim@example.com", createdAt: new Date(NOW - 400 * DAY).toISOString() }, "https://dl.new/signin");
    const session = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
    assert.equal(session.status, 200, await session.clone().text());
    const token = ((await session.json()) as any).token;
    const approved = await service.request("POST", `/web/cli-login/${started.userCode}/approve`, { token, headers: DL });
    assert.equal(approved.status, 200, await approved.clone().text());
    const claimed = (await directoryDb(service).prepare("SELECT visitor, account FROM funnel_events WHERE event = 'try_claimed'").get()) as any;
    assert.equal(claimed.visitor, VID);
    assert.ok(claimed.account !== null, "the claimed row names the account");
    assert.equal((await directoryDb(service).prepare("SELECT visitor_id FROM people WHERE github_id = ?").get(claimed.account) as any).visitor_id, VID);
  });

  it("drops invalid source fields instead of storing them (ENG-935)", async () => {
    const service = await world();
    const key = await issued(
      service,
      {
        deviceId: "device-badsrc-aaaa",
        source: {
          utmSource: "Bad Tag!",
          utmMedium: "",
          utmCampaign: "a".repeat(65),
          utmContent: "ok",
          referrer: "https://evil.example/path",
          dlVersion: "1.2",
          os: "plan9",
          ip: "198.51.100.9",
        },
      },
      { cf: { country: "XX" } },
    );
    const row = await tryRow(service, key.keyId);
    assert.equal(row.utm_source, null);
    assert.equal(row.utm_medium, null);
    assert.equal(row.utm_campaign, null);
    assert.equal(row.utm_content, "ok");
    assert.equal(row.referrer, null);
    assert.equal(row.dl_version, null);
    assert.equal(row.os, null);
    assert.equal(row.country, null);
    assert.equal(row.ip, undefined, "no raw IP is stored from the body");
  });

  it("groups the window by source and client family, excluding internal devices (ENG-935)", async () => {
    const service = await world();
    await adminConfig(service, { tryKeyInternalDevices: ["device-test-aaaa"] });
    const real1 = await issued(
      service,
      {
        deviceId: "device-real-1111",
        source: { utmSource: "hn", utmCampaign: "launch", referrer: "news.ycombinator.com", dlVersion: "1.2.3", os: "darwin" },
      },
      { cf: { country: "US" } },
    );
    const real2 = await issued(
      service,
      {
        deviceId: "device-real-2222",
        source: { utmSource: "hn", utmCampaign: "launch", referrer: "news.ycombinator.com", dlVersion: "1.2.3", os: "darwin" },
      },
      { cf: { country: "US" } },
    );
    await issued(
      service,
      {
        deviceId: "device-real-3333",
        source: { utmSource: "x", dlVersion: "1.2.4", os: "linux" },
      },
      { cf: { country: "DE" } },
    );
    await issued(
      service,
      {
        deviceId: "device-test-aaaa",
        source: { utmSource: "hn", utmCampaign: "launch", referrer: "news.ycombinator.com", dlVersion: "1.2.3", os: "darwin" },
      },
      { cf: { country: "US" } },
    );
    service.setLuminal(() => completion(luminalUsage(4_000, 10, 3_800)));
    assert.equal((await chat(service, real1.key)).status, 200);
    const { poll } = await cliClaim(service, real2.key, { id: 9201, login: "trysource" });
    assert.equal(poll.tryClaim, "claimed");
    const report = (await (await service.request("GET", `/admin/try-keys?since=${NOW - HOUR}&until=${NOW + HOUR}`, { headers: { cookie: await adminCookie(service) } })).json()) as any;
    assert.deepEqual(report.window.bySource, [
      { referrer: "news.ycombinator.com", utmSource: "hn", utmCampaign: "launch", keys: 2, firstRequest: 1, claimed: 1 },
      { referrer: "", utmSource: "x", utmCampaign: "", keys: 1, firstRequest: 0, claimed: 0 },
    ]);
    assert.deepEqual(report.window.byClient, [
      { dlVersion: "1.2.3", os: "darwin", keys: 2 },
      { dlVersion: "1.2.4", os: "linux", keys: 1 },
    ]);
  });

  it("cleanTrySource validates and normalizes untrusted source fields (ENG-935)", () => {
    const empty = { utmSource: null, utmMedium: null, utmCampaign: null, utmContent: null, referrer: null, dlVersion: null, os: null, country: null, visitorId: null };
    assert.deepEqual(cleanTrySource(undefined, undefined), empty);
    assert.deepEqual(cleanTrySource("not-an-object", undefined), empty);
    assert.deepEqual(
      cleanTrySource(
        { utmSource: "HN", utmMedium: "Email", utmCampaign: "Launch_2026", utmContent: "hero-1", referrer: "WWW.Example.COM", dlVersion: "1.2.3", os: "linux" },
        { country: "us" },
      ),
      { utmSource: "hn", utmMedium: "email", utmCampaign: "launch_2026", utmContent: "hero-1", referrer: "example.com", dlVersion: "1.2.3", os: "linux", country: "US", visitorId: null },
    );
    assert.deepEqual(
      cleanTrySource(
        { utmSource: "bad tag", utmMedium: "-lead", utmCampaign: "a".repeat(65), utmContent: "", referrer: "https://x.com", dlVersion: "1.2", os: "plan9" },
        { country: "T1" },
      ),
      empty,
    );
    assert.equal(cleanTrySource({}, { country: "XX" }).country, null);
    assert.equal(cleanTrySource({ referrer: "www." }, undefined).referrer, null);
    assert.equal(cleanTrySource({ os: "termux" }, undefined).os, "termux");
  });
});
