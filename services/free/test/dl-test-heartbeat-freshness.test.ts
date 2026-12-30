import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, NOW, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

const { HEARTBEAT_STALE_MS } = await import("../src/heartbeat.js");
const KEY = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret" };
const READ = "hb_read_key_for_uptime_dashboard_0123456789";
const MINUTE = 60_000;
const okBeat = (at: number) => ({ source: "dl-test", ts: at, bootId: "boot-1", checks: { devnull: true, sshd: true, units: true, disk: true, inodes: true }, detail: { disk: "root 12.4% used" } });

async function serviceWithReadKey(): Promise<Service> {
  return createService({ ...KEY, DL_TEST_HEARTBEAT_READ_KEY: READ });
}

async function beatViaAdmin(service: Service, cookie: string, at: number): Promise<void> {
  service.clock.now = at;
  const r = await service.request("POST", "/admin/heartbeat", { headers: { cookie }, body: okBeat(at) });
  assert.equal(r.status, 200);
}

describe("ENG-1210: GET /v1/health/dl-test (public dl-test heartbeat freshness)", () => {
  it("is 503 misconfigured without a read key, 401 with a wrong or missing key, accepts the key only as a Bearer or x-dl-heartbeat-key (never ?key=)", async () => {
    const bare = await createService({ ...KEY });
    const r0 = await bare.request("GET", "/v1/health/dl-test", { headers: { authorization: "Bearer anything" } });
    assert.equal(r0.status, 503);
    assert.equal(((await r0.json()) as { error: { code: string } }).error.code, "misconfigured");
    const service = await serviceWithReadKey();
    assert.equal((await service.request("GET", "/v1/health/dl-test")).status, 401);
    assert.equal((await service.request("GET", "/v1/health/dl-test", { headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await service.request("GET", "/v1/health/dl-test", { headers: { "x-dl-heartbeat-key": "wrong" } })).status, 401);
    // A key in the query string is not accepted (Ash, ENG-1210 review: no secret in a URL).
    assert.equal((await service.request("GET", `/v1/health/dl-test?key=${READ}`)).status, 401);
    // Authorized (no beat yet: 503 "stale", not 401): Bearer, x-dl-heartbeat-key.
    const bearer = await service.request("GET", "/v1/health/dl-test", { headers: { authorization: `Bearer ${READ}` } });
    assert.equal(bearer.status, 503);
    assert.notEqual(((await bearer.json()) as { error?: { code: string } }).error?.code, "unauthorized");
    const header = await service.request("GET", "/v1/health/dl-test", { headers: { "x-dl-heartbeat-key": READ } });
    assert.equal(header.status, 503);
  });

  it("is 503 with no beat, 200 fresh with only freshness fields, and 503 again once the beat is 4 minutes old", async () => {
    const service = await serviceWithReadKey();
    const cookie = await adminCookie(service);
    const t0 = NOW;
    service.clock.now = t0;
    const none = await service.request("GET", "/v1/health/dl-test", { headers: { authorization: `Bearer ${READ}` } });
    assert.equal(none.status, 503);
    const noneBody = (await none.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(noneBody).sort(), ["ageSeconds", "fresh", "staleAfterSeconds"]);
    assert.equal(noneBody.fresh, false);
    assert.equal(noneBody.ageSeconds, null);
    assert.equal(noneBody.staleAfterSeconds, HEARTBEAT_STALE_MS / 1000);

    await beatViaAdmin(service, cookie, t0);
    // The beat is stored with the harness clock as receivedAt (NOW), whatever the beat's ts says.
    service.clock.now = NOW + 61_000;
    const fresh = await service.request("GET", "/v1/health/dl-test", { headers: { authorization: `Bearer ${READ}` } });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers.get("cache-control"), "no-store");
    const body = (await fresh.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ["ageSeconds", "fresh", "staleAfterSeconds"]);
    assert.equal(body.fresh, true);
    assert.equal(body.ageSeconds, 61);
    const head = await service.request("HEAD", "/v1/health/dl-test", { headers: { authorization: `Bearer ${READ}` } });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");

    // The exact boundary: fresh while ageMs < HEARTBEAT_STALE_MS; at ageMs === HEARTBEAT_STALE_MS
    // the watcher's evaluateHeartbeat is silent too (silenceMs >= HEARTBEAT_STALE_MS -> down).
    service.clock.now = NOW + HEARTBEAT_STALE_MS - 1;
    assert.equal((await service.request("GET", "/v1/health/dl-test", { headers: { authorization: `Bearer ${READ}` } })).status, 200);
    service.clock.now = NOW + HEARTBEAT_STALE_MS;
    const boundary = await service.request("GET", "/v1/health/dl-test", { headers: { authorization: `Bearer ${READ}` } });
    assert.equal(boundary.status, 503, "at exactly HEARTBEAT_STALE_MS the freshness read is down, like the watcher");
    const boundaryBody = (await boundary.json()) as Record<string, unknown>;
    assert.equal(boundaryBody.fresh, false);
    assert.equal(boundaryBody.ageSeconds, HEARTBEAT_STALE_MS / 1000);
  });

  it("never leaks the beat's checks, detail, bootId, incident or refusals", async () => {
    const service = await serviceWithReadKey();
    const cookie = await adminCookie(service);
    await beatViaAdmin(service, cookie, NOW);
    service.clock.now = NOW + 30_000;
    const raw = await (await service.request("GET", "/v1/health/dl-test", { headers: { authorization: `Bearer ${READ}` } })).text();
    for (const word of ["devnull", "sshd", "units", "disk", "inodes", "boot-1", "detail", "incident", "refusal"]) {
      assert.equal(raw.includes(word), false, `payload mentions ${word}`);
    }
  });
});
