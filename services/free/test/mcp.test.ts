import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completion, createService, luminalUsage, MODEL, type Service } from "./harness.js";
import { buy, DL, emailSignIn, FakeStripe, PAID_VARS } from "./paid-fixtures.js";

/**
 * ENG-970: management keys (`dl_mk_`) and the hosted MCP endpoint (POST /mcp, Streamable HTTP
 * JSON-RPC 2.0). One request of luminalUsage(900, 50) is 950 real tokens (prompt + completion).
 */

const NOW = Date.UTC(2026, 10, 26, 9); // a Thursday
const KEYS = { OPENAI_API_KEY: "sk-openai-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };

async function world() {
  const service = await createService({ ...PAID_VARS, ...KEYS }, { userEmail: true, email: true });
  service.clock.now = NOW;
  service.setLuminal(() => completion(luminalUsage(900, 50)));
  const stripe = new FakeStripe(service);
  return { service, stripe };
}

async function paidAccount(service: Service, stripe: FakeStripe, email = "pat@example.com") {
  const session = await buy(service, stripe, "starter", email);
  const signedIn = await emailSignIn(service, email, session.id);
  return { token: signedIn.token };
}

async function createManagementKey(service: Service, token: string, body: Record<string, unknown> = { name: "rerun" }) {
  const response = await service.request("POST", "/web/management-keys", { token, body, headers: DL });
  return { response, body: (await response.json()) as Record<string, any> };
}

async function listManagementKeys(service: Service, token: string) {
  const response = await service.request("GET", "/web/management-keys", { token });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as { keys: Array<Record<string, any>>; max: number };
}

let rpcId = 0;

async function rpc(service: Service, key: string, message: unknown) {
  const response = await service.request("POST", "/mcp", { token: key, body: message });
  const text = await response.text();
  let body: any;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  return { response, body, text };
}

async function callTool(service: Service, key: string, name: string, args: Record<string, unknown> = {}) {
  const { response, body, text } = await rpc(service, key, { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } });
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.error, undefined, JSON.stringify(body));
  const result = body.result as { content: Array<{ type: string; text: string }>; structuredContent: any; isError?: boolean };
  assert.equal(result.content[0]!.type, "text");
  assert.deepEqual(JSON.parse(result.content[0]!.text), result.structuredContent);
  return { result, payload: result.structuredContent, text: result.content[0]!.text, isError: result.isError === true };
}

function chat(service: Service, key: string) {
  return service.request("POST", "/v1/chat/completions", {
    token: key,
    headers: { "user-agent": "opencode/1.2" },
    body: { model: MODEL, messages: [{ role: "user", content: "hi" }] },
  });
}

function anthropic(service: Service, key: string, header: "x-api-key" | "bearer" = "x-api-key") {
  return service.request("POST", "/anthropic/v1/messages", {
    ...(header === "bearer" ? { token: key } : {}),
    headers: { ...(header === "x-api-key" ? { "x-api-key": key } : {}), "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1 (external, cli)" },
    body: { model: MODEL, max_tokens: 5, messages: [{ role: "user", content: "hi" }] },
  });
}

describe("management keys and MCP (ENG-970)", () => {
  it("creates management keys on the web endpoints, shown once, listed without secrets, max 2", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const a = await createManagementKey(service, token, { name: "rerun" });
    assert.equal(a.response.status, 201, JSON.stringify(a.body));
    assert.match(a.body.key as string, /^dl_mk_[0-9a-z]{1,11}_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
    assert.equal(a.body.kind, "management");
    assert.equal(a.body.format, "dl_mk");
    assert.equal(a.body.name, "rerun");
    assert.equal(a.body.lastUsedAt, null);
    assert.equal(a.body.hint, `dl_mk_…${(a.body.key as string).slice(-4)}`);
    const secret = (a.body.key as string).slice(-43);

    const listed = await listManagementKeys(service, token);
    assert.equal(listed.max, 2);
    assert.deepEqual(listed.keys.map((key) => [key.id, key.name, key.kind, key.format, "key" in key]), [[a.body.id, "rerun", "management", "dl_mk", false]]);
    assert.equal(JSON.stringify(listed).includes(secret), false, "the full secret never appears in a list response");

    const b = await createManagementKey(service, token, { name: "rerun-2" });
    assert.equal(b.response.status, 201, JSON.stringify(b.body));
    const third = await createManagementKey(service, token, { name: "rerun-3" });
    assert.equal(third.response.status, 409);
    assert.equal(third.body.error?.code, "key_limit_reached");

    // A management key never carries a weekly limit (it never serves inference).
    const fresh = await paidAccount(service, stripe, "other@example.com");
    const limited = await createManagementKey(service, fresh.token, { name: "bad", weeklyLimit: 1000 });
    assert.equal(limited.response.status, 400);
    assert.equal(limited.body.error?.code, "invalid_request");
    // A missing name gets the default "management key N".
    const defaulted = await createManagementKey(service, fresh.token, {});
    assert.equal(defaulted.response.status, 201, JSON.stringify(defaulted.body));
    assert.equal(defaulted.body.name, "management key 1");

    // Revoking removes it from the list.
    const revoked = await service.request("DELETE", `/web/management-keys/${a.body.id}`, { token, headers: DL });
    assert.equal(revoked.status, 200);
    assert.deepEqual(await revoked.json(), { id: a.body.id, revoked: true });
    assert.deepEqual((await listManagementKeys(service, token)).keys.map((key) => key.id), [b.body.id]);
    const again = await service.request("DELETE", `/web/management-keys/${a.body.id}`, { token, headers: DL });
    assert.equal(again.status, 404);
    assert.equal(((await again.json()) as any).error.code, "key_not_found");
  });

  it("answers MCP initialize, notifications, ping and tools/list; other HTTP methods are 405", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const { body: made } = await createManagementKey(service, token);
    const key = made.key as string;

    const init = await rpc(service, key, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    assert.equal(init.response.status, 200);
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    assert.deepEqual(init.body.result.capabilities, { tools: {} });
    assert.equal(init.body.result.serverInfo.name, "dl-new-mcp");

    const notified = await rpc(service, key, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notified.response.status, 202);
    assert.equal(notified.text, "");

    const ping = await rpc(service, key, { jsonrpc: "2.0", id: 2, method: "ping" });
    assert.equal(ping.response.status, 200);
    assert.deepEqual(ping.body.result, {});

    const tools = await rpc(service, key, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    assert.equal(tools.response.status, 200);
    const names = (tools.body.result.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>).map((tool) => tool.name).sort();
    assert.deepEqual(names, ["create_key", "list_keys", "revoke_key", "update_key_limit"]);
    for (const tool of tools.body.result.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>) {
      assert.equal(tool.inputSchema.type, "object", tool.name);
    }
    const createSchema = (tools.body.result.tools as Array<{ name: string; inputSchema: any }>).find((tool) => tool.name === "create_key")!;
    assert.deepEqual(createSchema.inputSchema.required, ["name"]);

    for (const method of ["GET", "DELETE"]) {
      const response = await service.request(method, "/mcp", { token: key });
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get("allow"), "POST");
    }
  });

  it("create_key issues a working dl_sk_ key and list_keys shows this week's usage", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const { body: made } = await createManagementKey(service, token);
    const managementKey = made.key as string;

    const created = await callTool(service, managementKey, "create_key", { name: "client-1", weeklyLimit: 1000 });
    assert.equal(created.isError, false, created.text);
    assert.equal(created.result.isError, undefined);
    const clientKey = created.payload.key as string;
    assert.match(clientKey, /^dl_sk_[0-9a-z]{1,11}_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.payload.name, "client-1");
    assert.equal(created.payload.weeklyLimit, 1000);
    assert.match(created.payload.createdAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(typeof created.payload.id, "string");
    assert.deepEqual(Object.keys(created.payload).sort(), ["anthropicBaseUrl", "createdAt", "id", "key", "models", "name", "openaiBaseUrl", "weeklyLimit"]);
    // Everything a client tool needs, so nobody goes back to dl.new for the rest.
    assert.equal(created.payload.openaiBaseUrl, "https://api.dl.new/v1");
    assert.equal(created.payload.anthropicBaseUrl, "https://api.dl.new/anthropic");
    const usable = await service.request("GET", "/v1/models", { token: clientKey });
    assert.equal(usable.status, 200, await usable.clone().text());
    assert.ok(created.payload.models.includes(MODEL), JSON.stringify(created.payload.models));
    assert.deepEqual(created.payload.models, ((await usable.json()) as { data: Array<{ id: string }> }).data.map((model) => model.id), "the same models the new key lists");
    // The key the tool returned is the only place the secret appears.
    assert.equal(created.text.includes(clientKey), true);

    const first = await chat(service, clientKey);
    assert.equal(first.status, 200, await first.clone().text());

    const listed = await callTool(service, managementKey, "list_keys");
    assert.equal(listed.isError, false, listed.text);
    assert.ok(Array.isArray(listed.payload));
    const row = (listed.payload as Array<Record<string, any>>).find((entry) => entry.id === created.payload.id)!;
    assert.deepEqual(Object.keys(row).sort(), ["createdAt", "id", "kind", "lastUsedAt", "name", "weeklyLimit", "weeklyUsed"]);
    assert.equal(row.kind, "tool");
    assert.equal(row.name, "client-1");
    assert.equal(row.weeklyLimit, 1000);
    assert.equal(row.weeklyUsed, 950);
    assert.match(row.lastUsedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(listed.text.includes(clientKey.slice(-43)), false, "list_keys never returns an API key secret");

    // The management key's last_used_at is set by the MCP calls, and its secret is never listed.
    const keys = await listManagementKeys(service, token);
    const mgmtRow = keys.keys.find((entry) => entry.id === made.id)!;
    assert.match(mgmtRow.lastUsedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(JSON.stringify(keys).includes(managementKey.slice(-43)), false);
  });

  it("a paid account holds 100 API keys, one per client, and the 101st is refused", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const { body: made } = await createManagementKey(service, token);
    for (let n = 1; n <= 100; n++) {
      const created = await callTool(service, made.key, "create_key", { name: `client-${n}` });
      assert.equal(created.isError, false, `client-${n}: ${created.text}`);
    }
    const over = await callTool(service, made.key, "create_key", { name: "client-101" });
    assert.equal(over.isError, true);
    assert.equal(over.payload.error.code, "key_limit_reached");
    const web = (await (await service.request("GET", "/web/api-keys", { token })).json()) as { keys: unknown[]; max: number };
    assert.equal(web.max, 100, "dl.new/keys shows the same limit");
    assert.equal(web.keys.length, 100);
  });

  it("enforces weeklyLimit on that key only, and update_key_limit sets and clears it", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const { body: made } = await createManagementKey(service, token);
    const managementKey = made.key as string;

    const a = await callTool(service, managementKey, "create_key", { name: "a", weeklyLimit: 1000 });
    const b = await callTool(service, managementKey, "create_key", { name: "b", weeklyLimit: 100000 });
    const keyA = a.payload.key as string;
    const keyB = b.payload.key as string;

    // 950 then 1900 real tokens (one-request overshoot allowed when nothing else is in flight).
    assert.equal((await chat(service, keyA)).status, 200);
    assert.equal((await chat(service, keyA)).status, 200);
    const refused = await chat(service, keyA);
    assert.equal(refused.status, 402);
    const body = (await refused.json()) as { error: Record<string, any> };
    assert.equal(body.error.code, "key_limit");
    assert.equal(body.error.keyId, a.payload.id);
    assert.equal(body.error.limit, 1000);
    assert.equal(body.error.used, 1900);
    assert.equal((await chat(service, keyB)).status, 200, "other keys on the account keep working");

    const cleared = await callTool(service, managementKey, "update_key_limit", { id: a.payload.id, weeklyLimit: null });
    assert.equal(cleared.isError, false, cleared.text);
    assert.equal(cleared.payload.weeklyLimit, null);
    assert.equal(cleared.payload.weeklyUsed, 1900);
    assert.equal((await chat(service, keyA)).status, 200, "clearing the limit lets the key work again");

    const lowered = await callTool(service, managementKey, "update_key_limit", { id: a.payload.id, weeklyLimit: 50 });
    assert.equal(lowered.isError, false, lowered.text);
    assert.equal(lowered.payload.weeklyLimit, 50);
    const blocked = await chat(service, keyA);
    assert.equal(blocked.status, 402);
    assert.equal(((await blocked.json()) as any).error.code, "key_limit");

    for (const weeklyLimit of [0, -5, 1.5, "100"]) {
      const bad = await callTool(service, managementKey, "update_key_limit", { id: a.payload.id, weeklyLimit });
      assert.equal(bad.isError, true, JSON.stringify(weeklyLimit));
      assert.equal(bad.payload.error.code, "invalid_request");
    }
    const missing = await callTool(service, managementKey, "update_key_limit", { id: a.payload.id });
    assert.equal(missing.isError, true);
    assert.equal(missing.payload.error.code, "invalid_request");
    const unknown = await callTool(service, managementKey, "update_key_limit", { id: "abcdef123456", weeklyLimit: 1000 });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.payload.error.code, "key_not_found");
  });

  it("revoke_key stops the key at once, and an unknown id is key_not_found", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const { body: made } = await createManagementKey(service, token);
    const managementKey = made.key as string;

    const created = await callTool(service, managementKey, "create_key", { name: "client-1" });
    const clientKey = created.payload.key as string;
    assert.equal((await chat(service, clientKey)).status, 200);

    const revoked = await callTool(service, managementKey, "revoke_key", { id: created.payload.id });
    assert.equal(revoked.isError, false, revoked.text);
    assert.deepEqual(revoked.payload, { id: created.payload.id, revoked: true });
    assert.equal((await chat(service, clientKey)).status, 401);

    const again = await callTool(service, managementKey, "revoke_key", { id: created.payload.id });
    assert.equal(again.isError, true);
    assert.equal(again.payload.error.code, "key_not_found");
    const malformed = await callTool(service, managementKey, "revoke_key", { id: "not-an-id" });
    assert.equal(malformed.isError, true);
    assert.equal(malformed.payload.error.code, "key_not_found");
    // Management keys themselves are managed on dl.new/keys, not through the MCP tools.
    const own = await callTool(service, managementKey, "revoke_key", { id: made.id });
    assert.equal(own.isError, true);
    assert.equal(own.payload.error.code, "key_not_found");
  });

  it("a management key is refused on inference, and serving keys are refused on /mcp", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const { body: made } = await createManagementKey(service, token);
    const managementKey = made.key as string;

    const chatRefused = await chat(service, managementKey);
    assert.equal(chatRefused.status, 401);
    assert.equal(((await chatRefused.json()) as any).error.code, "invalid_key");
    for (const header of ["x-api-key", "bearer"] as const) {
      const anthropicRefused = await anthropic(service, managementKey, header);
      assert.equal(anthropicRefused.status, 401, header);
      const refusedBody = (await anthropicRefused.json()) as Record<string, any>;
      assert.ok(refusedBody.error, header);
    }
    const responsesRefused = await service.request("POST", "/v1/responses", {
      token: managementKey,
      body: { model: MODEL, input: "hi" },
    });
    assert.equal(responsesRefused.status, 401);

    // Re-prefixing the same id and secret as a dlk_ server key must not authenticate either.
    const parts = /^dl_mk_([0-9a-z]{1,11})_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/.exec(managementKey)!;
    const accountNumber = parseInt(parts[1]!, 36);
    const dlk = `dlk_${accountNumber}_${parts[2]}_${parts[3]}`;
    const disguised = await chat(service, dlk);
    assert.equal(disguised.status, 401);
    assert.equal(((await disguised.json()) as any).error.code, "invalid_key");

    // A serving key (dl_sk_) cannot manage keys over /mcp.
    const created = await callTool(service, managementKey, "create_key", { name: "client-1" });
    const servingKey = created.payload.key as string;
    const servingOnMcp = await rpc(service, servingKey, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(servingOnMcp.response.status, 401);
    assert.equal(servingOnMcp.body.error?.code, "invalid_token");

    const anonymous = await service.request("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    assert.equal(anonymous.status, 401);
    const revokedMgmt = await createManagementKey(service, token, { name: "temp" });
    await service.request("DELETE", `/web/management-keys/${revokedMgmt.body.id}`, { token, headers: DL });
    const dead = await rpc(service, revokedMgmt.body.key as string, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(dead.response.status, 401);
  });

  it("account A's management key cannot list, revoke or limit account B's keys", async () => {
    const { service, stripe } = await world();
    const a = await paidAccount(service, stripe, "alice@example.com");
    const b = await paidAccount(service, stripe, "bob@example.com");
    const mgmtA = (await createManagementKey(service, a.token, { name: "a-mcp" })).body.key as string;
    const mgmtB = (await createManagementKey(service, b.token, { name: "b-mcp" })).body.key as string;

    const bKeyResponse = await service.request("POST", "/web/api-keys", { token: b.token, body: { name: "b-client", weeklyLimit: 5000 }, headers: DL });
    assert.equal(bKeyResponse.status, 201, await bKeyResponse.clone().text());
    const bKey = (await bKeyResponse.json()) as Record<string, any>;
    assert.equal((await chat(service, bKey.key as string)).status, 200);

    const listedByA = await callTool(service, mgmtA, "list_keys");
    assert.equal(listedByA.isError, false, listedByA.text);
    assert.equal((listedByA.payload as Array<Record<string, any>>).some((entry) => entry.id === bKey.id), false);
    assert.equal(listedByA.text.includes("b-client"), false);

    const revokeByA = await callTool(service, mgmtA, "revoke_key", { id: bKey.id });
    assert.equal(revokeByA.isError, true);
    assert.equal(revokeByA.payload.error.code, "key_not_found");
    assert.equal((await chat(service, bKey.key as string)).status, 200, "B's key still works");

    const limitByA = await callTool(service, mgmtA, "update_key_limit", { id: bKey.id, weeklyLimit: 1 });
    assert.equal(limitByA.isError, true);
    assert.equal(limitByA.payload.error.code, "key_not_found");

    // B's own management key sees its key with the original limit.
    const listedByB = await callTool(service, mgmtB, "list_keys");
    const bRow = (listedByB.payload as Array<Record<string, any>>).find((entry) => entry.id === bKey.id)!;
    assert.equal(bRow.weeklyLimit, 5000);
    assert.equal(bRow.weeklyUsed, 1900);
  });

  it("validates tool input and reports JSON-RPC errors", async () => {
    const { service, stripe } = await world();
    const { token } = await paidAccount(service, stripe);
    const { body: made } = await createManagementKey(service, token);
    const managementKey = made.key as string;

    for (const args of [{}, { name: "" }, { name: "x".repeat(65) }, { name: 42 }]) {
      const bad = await callTool(service, managementKey, "create_key", args);
      assert.equal(bad.isError, true, JSON.stringify(args));
      assert.equal(bad.payload.error.code, "invalid_request");
    }
    for (const weeklyLimit of [0, -5, 1.5, "100"]) {
      const bad = await callTool(service, managementKey, "create_key", { name: "client", weeklyLimit });
      assert.equal(bad.isError, true, JSON.stringify(weeklyLimit));
      assert.equal(bad.payload.error.code, "invalid_request");
    }

    const ok = await callTool(service, managementKey, "create_key", { name: "client-1" });
    assert.equal(ok.isError, false, ok.text);
    const duplicate = await callTool(service, managementKey, "create_key", { name: "client-1" });
    assert.equal(duplicate.isError, true);
    assert.equal(duplicate.payload.error.code, "key_name_taken");

    const unknownTool = await rpc(service, managementKey, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "nope", arguments: {} } });
    assert.equal(unknownTool.response.status, 200);
    assert.equal(unknownTool.body.error.code, -32602);
    const unknownMethod = await rpc(service, managementKey, { jsonrpc: "2.0", id: 11, method: "nope/nope" });
    assert.equal(unknownMethod.response.status, 200);
    assert.equal(unknownMethod.body.error.code, -32601);
    const malformed = await rpc(service, managementKey, "{not json");
    assert.equal(malformed.response.status, 400);
    assert.equal(malformed.body.error.code, -32700);
    assert.equal(malformed.body.id, null);
    const batch = await rpc(service, managementKey, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    assert.equal(batch.response.status, 400);
    assert.equal(batch.body.error.code, -32600);
  });
});
