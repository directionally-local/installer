import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createInvite, createService, luminalUsage, MODEL, sse, type Service } from "./harness.js";

/**
 * The client's `stream` value is forwarded to upstreams as it came in, but the router only reads
 * the exact boolean `true` as streaming. A string or number made providers stream while the
 * router read the reply as JSON: no usage parsed, nothing billed. And a 2xx whose body is not
 * readable JSON was settled as no usage and returned to the client as a free 200.
 */

let ips = 0;
const ip = () => `10.13.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

async function member(vars: Record<string, string> = {}): Promise<{ service: Service; token: string }> {
  const service = await createService({ LUMINAL_API_KEY: "lum-test", ...vars });
  const adminToken = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service, adminToken) })).access_token;
  return { service, token };
}

const chat = (service: Service, token: string, body: Record<string, unknown>) => service.request("POST", "/v1/chat/completions", { token, ip: ip(), body });

async function usedThisWeek(service: Service, token: string): Promise<number> {
  const body = (await (await service.request("GET", "/v1/me", { token })).json()) as { pools: Record<string, { usedThisWeek: number }> };
  return body.pools.deepseek!.usedThisWeek;
}

function db(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}
const lastRow = (service: Service) =>
  db(service).prepare("SELECT status, charged_tokens, cost_usd FROM requests ORDER BY id DESC LIMIT 1").get() as Record<string, any>;

describe("stream normalisation", () => {
  it("rejects a non-boolean stream instead of forwarding it raw", async () => {
    const { service, token } = await member();
    for (const stream of ["true", 1]) {
      const response = await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "hello" }], stream });
      assert.equal(response.status, 400, JSON.stringify(stream));
      const body = (await response.json()) as { error: { code: string } };
      assert.equal(body.error.code, "invalid_request", JSON.stringify(stream));
      assert.equal(service.calls.luminal.length, 0, "nothing was forwarded");
      assert.equal(await usedThisWeek(service, token), 0, "nothing was billed");
    }
  });

  it("still forwards a real boolean stream", async () => {
    const { service, token } = await member();
    service.setLuminal(() => sse([JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" } }] }), JSON.stringify({ choices: [], usage: luminalUsage(100, 10) })]));
    const response = await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "hello" }], stream: true });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    await response.text();
    assert.equal(service.calls.luminal[0]!.body.stream, true);
    assert.equal(await usedThisWeek(service, token), 100 + 10 + Math.ceil(0));
  });

  it("bills a provider's unreadable 200 instead of returning it free", async () => {
    const { service, token } = await member();
    service.setLuminal(() => new Response("not json at all", { status: 200, headers: { "content-type": "application/json" } }));
    const response = await chat(service, token, { model: MODEL, messages: [{ role: "user", content: "hello" }], stream: false });
    assert.equal(response.status, 502);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "upstream_error");
    const row = lastRow(service);
    assert.equal(row.status, "upstream_unreadable");
    assert.ok(row.charged_tokens > 0, `charged ${row.charged_tokens}`);
    assert.ok(row.cost_usd > 0, `cost ${row.cost_usd}`);
  });
});
