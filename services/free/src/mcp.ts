/**
 * ENG-970: the hosted MCP endpoint (POST /mcp, served at https://api.dl.new/mcp).
 *
 * Streamable HTTP JSON-RPC 2.0, stateless. A management key (`dl_mk_`) is the bearer; it can
 * only manage this account's API keys (create/list/revoke/update weekly limit) and never serves
 * inference. Tool handlers reuse the same key code as /web/api-keys (makeApiKey -> createKey).
 */

import { account, apiKeyModelIds, blockedError, VERSION, type Ctx } from "./app.js";
import { parseManagementKey } from "./accounts.js";
import { makeApiKey } from "./paid-web.js";
import { apiError, json } from "./errors.js";
import type { ServerKeyView } from "./account-object.js";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const KEY_ID = /^[a-z0-9]{12}$/;

const TOOLS = [
  {
    name: "create_key",
    description: "Create a dl.new API key (dl_sk_) for this account. The key secret is returned only in this response, with everything a client tool needs to use it: openaiBaseUrl (or anthropicBaseUrl for Anthropic-style tools) and models, the model ids the key may use.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "A name for the key (1-64 printable characters, unique on the account)." },
        weeklyLimit: { type: ["integer", "null"], description: "Optional weekly real-token limit; null or omitted for no limit." },
      },
      required: ["name"],
    },
  },
  {
    name: "list_keys",
    description: "List this account's API keys (kind tool) with their weekly limits and usage. Never returns a secret.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "revoke_key",
    description: "Revoke one of this account's API keys by id.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", pattern: "^[a-z0-9]{12}$", description: "The API key id." } },
      required: ["id"],
    },
  },
  {
    name: "update_key_limit",
    description: "Set or clear one API key's weekly real-token limit. null clears the limit.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", pattern: "^[a-z0-9]{12}$", description: "The API key id." },
        weeklyLimit: { type: ["integer", "null"], description: "A positive whole number of tokens, or null for no limit." },
      },
      required: ["id", "weeklyLimit"],
    },
  },
];

type JsonRpcId = string | number | null;

function rpcResult(id: JsonRpcId, result: unknown): Response {
  return json({ jsonrpc: "2.0", id, result });
}

function rpcError(id: JsonRpcId, code: number, message: string, status = 200): Response {
  return json({ jsonrpc: "2.0", id, error: { code, message } }, status);
}

function toolResult(payload: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

function toolError(code: string, message: string): Record<string, unknown> {
  return toolResult({ error: { code, message } }, true);
}

function keyRow(key: ServerKeyView, usage: Record<string, { real: number }>): Record<string, unknown> {
  return {
    id: key.id,
    name: key.name,
    kind: key.kind,
    weeklyLimit: key.weeklyLimit,
    weeklyUsed: usage[key.id]?.real ?? 0,
    lastUsedAt: key.lastUsedAt === null ? null : new Date(key.lastUsedAt).toISOString(),
    createdAt: new Date(key.createdAt).toISOString(),
  };
}

async function createKeyTool(c: Ctx, accountNumber: number, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const name = args.name;
  if (typeof name !== "string" || name.trim() === "") {
    return toolError("invalid_request", "Send {name}: 1 to 64 printable characters, e.g. the client's name.");
  }
  const weeklyLimit = args.weeklyLimit;
  if (weeklyLimit !== undefined && weeklyLimit !== null) {
    if (typeof weeklyLimit !== "number" || !Number.isSafeInteger(weeklyLimit) || weeklyLimit <= 0) {
      return toolError("invalid_request", "Send {weeklyLimit}: a positive whole number of tokens, or null for no limit.");
    }
  }
  const response = await makeApiKey(c, accountNumber, name, "with the management key", weeklyLimit);
  if (response.status === 201) {
    const made = (await response.json()) as Record<string, unknown> & { id: string; name: string; key: string; weeklyLimit: number | null; createdAt: string };
    const apiBase = new URL(c.config.webApiUrl).origin;
    // The key exists now and is shown only here: a model list that can't be read never loses it.
    const models = await apiKeyModelIds(c, accountNumber).catch((error: unknown) => {
      console.error("mcp: model list failed", error instanceof Error ? error.name : "error");
      return undefined;
    });
    return toolResult({
      id: made.id,
      name: made.name,
      key: made.key,
      openaiBaseUrl: `${apiBase}/v1`,
      anthropicBaseUrl: `${apiBase}/anthropic`,
      ...(models ? { models } : {}),
      weeklyLimit: made.weeklyLimit,
      createdAt: made.createdAt,
    });
  }
  const body = (await response.json().catch(() => undefined)) as { error?: { code?: string; message?: string } } | undefined;
  return toolError(body?.error?.code ?? "error", body?.error?.message ?? "Could not create the key.");
}

async function listKeysTool(c: Ctx, accountNumber: number): Promise<Record<string, unknown>> {
  const person = account(c, accountNumber);
  const keys = (await person.listKeys()).filter((key) => key.kind === "tool");
  const usage = await person.keyUsageThisWeek(c.now());
  return toolResult(keys.map((key) => keyRow(key, usage)));
}

async function revokeKeyTool(c: Ctx, accountNumber: number, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = args.id;
  if (typeof id !== "string" || !KEY_ID.test(id)) return toolError("key_not_found", "No API key with that id on this account.");
  if (!(await account(c, accountNumber).revokeKey(id, "tool"))) return toolError("key_not_found", "No API key with that id on this account.");
  return toolResult({ id, revoked: true });
}

async function updateKeyLimitTool(c: Ctx, accountNumber: number, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!Object.hasOwn(args, "weeklyLimit")) return toolError("invalid_request", "Send {weeklyLimit}: a positive whole number of tokens, or null for no limit.");
  const raw = args.weeklyLimit;
  if (raw !== null && (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0)) {
    return toolError("invalid_request", "Send {weeklyLimit}: a positive whole number of tokens, or null for no limit.");
  }
  const id = args.id;
  if (typeof id !== "string" || !KEY_ID.test(id)) return toolError("key_not_found", "No API key with that id on this account.");
  const person = account(c, accountNumber);
  const updated = await person.setKeyWeeklyLimit(id, raw as number | null, "tool");
  if (!updated) return toolError("key_not_found", "No API key with that id on this account.");
  const usage = await person.keyUsageThisWeek(c.now());
  return toolResult(keyRow(updated, usage));
}

export async function mcpRoute(c: Ctx, method: string): Promise<Response> {
  if (method !== "POST") return apiError(405, "method_not_allowed", "Use POST for MCP.", {}, { allow: "POST" });
  const match = /^Bearer\s+(\S+)$/i.exec(c.request.headers.get("authorization") ?? "");
  const parsed = match ? parseManagementKey(match[1]!) : undefined;
  const owner = parsed ? await account(c, parsed.account).verifyManagementKey(parsed.id, parsed.secret, c.now()) : undefined;
  if (!owner) return apiError(401, "invalid_token", "Missing or invalid management key. Create one at dl.new/keys.", {}, { "www-authenticate": "Bearer" });
  if (owner.status === "blocked") return blockedError();
  if (owner.status === "suspended") return apiError(403, "suspended", "This account is suspended from the free tier.");

  let body: unknown;
  try {
    body = JSON.parse(await c.request.text());
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return rpcError(null, -32600, "Invalid Request", 400);
  const request = body as Record<string, unknown>;
  const hasId = Object.hasOwn(request, "id") && request.id !== undefined;
  const id: JsonRpcId = hasId && (typeof request.id === "string" || typeof request.id === "number" || request.id === null) ? request.id : null;
  if (typeof request.method !== "string") return rpcError(id, -32600, "Invalid Request", 400);
  if (!hasId) return new Response(null, { status: 202 });

  const params = request.params && typeof request.params === "object" && !Array.isArray(request.params) ? (request.params as Record<string, unknown>) : undefined;
  if (request.method === "initialize") {
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : undefined;
    const protocolVersion = requested && (PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
    return rpcResult(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "dl-new-mcp", version: VERSION } });
  }
  if (request.method === "ping") return rpcResult(id, {});
  if (request.method === "tools/list") return rpcResult(id, { tools: TOOLS });
  if (request.method === "tools/call") {
    if (!params || typeof params.name !== "string") return rpcError(id, -32602, "Invalid params");
    const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
    if (params.name === "create_key") return rpcResult(id, await createKeyTool(c, owner.githubId, args));
    if (params.name === "list_keys") return rpcResult(id, await listKeysTool(c, owner.githubId));
    if (params.name === "revoke_key") return rpcResult(id, await revokeKeyTool(c, owner.githubId, args));
    if (params.name === "update_key_limit") return rpcResult(id, await updateKeyLimitTool(c, owner.githubId, args));
    return rpcError(id, -32602, `Unknown tool: ${params.name}`);
  }
  return rpcError(id, -32601, `Method not found: ${request.method}`);
}
