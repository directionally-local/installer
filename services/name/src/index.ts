import type { DurableObjectNamespace } from "cloudflare:workers";
import { canonicalRequest, parseAuthorization, sha256Hex, timingSafeEqual, verifyEd25519, withinClockSkew } from "../../shared/src/auth.js";
import { ConfigError, readNameServiceConfig, type NameServiceConfig } from "../../shared/src/config.js";
import { json, problem } from "../../shared/src/problem.js";
import { EXPORT_PATH } from "../../shared/src/backup-export.js";
import { auditDayKey, type AuditObject } from "./audit-object.js";
import { AUDIT_DAYS_INSTANCE, INDEX_GAPS_INSTANCE, exportName, type NameBackupDocument, type NameExportEnv } from "./export.js";
import type { IndexObject } from "./index-object.js";
import { canRenew, type Lease } from "./lease.js";
import type { NameObject } from "./name-object.js";
import { fqdn, shardOf, validateName } from "./names.js";
import type { RateLimiterObject } from "./rate-limit-object.js";
import { validateDnsTarget } from "./targets.js";

/**
 * The name service's HTTP surface. Phase 1a: health, claim, status, renew, release, and the
 * admin revoke. DNS-01 and the rest of the admin API come in 1b and 1c.
 */

export const VERSION = "0.1.0";

export interface Env {
  ZONE: string;
  DNS_PROVIDER?: string;
  CF_DNS_API_TOKEN?: string;
  CF_ZONE_ID?: string;
  ADMIN_TOKEN?: string;
  LEASE_DAYS?: string;
  GRACE_DAYS?: string;
  QUARANTINE_DAYS?: string;
  TRUST_FORWARDED_FOR?: string;
  NAME_OBJECT: DurableObjectNamespace<NameObject>;
  INDEX_OBJECT: DurableObjectNamespace<IndexObject>;
  RATE_LIMITER: DurableObjectNamespace<RateLimiterObject>;
  AUDIT: DurableObjectNamespace<AuditObject>;
  /** ENG-574: the bearer token the dl-test backup puller sends to the export endpoint. Never logged. */
  DL_EXPORT_TOKEN?: string;
  /** ENG-574: enables POST /__restore for the restore proof. Unset in production, so the route does not exist there. */
  RESTORE_TOKEN?: string;
}

const CLAIM_LIMIT = { capacity: 5, perHour: 5 };
/** ENG-574's export: 5 requests a minute per network (the bucket refills over the hour). */
const EXPORT_LIMIT = { capacity: 5, perHour: 300 };
const NONCE_TTL_MS = 10 * 60 * 1000;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const now = Date.now();
    let config: NameServiceConfig;
    try {
      config = readNameServiceConfig(env as unknown as Record<string, unknown>);
    } catch (error) {
      if (error instanceof ConfigError) return problem(500, "misconfigured", "Service misconfigured", error.message);
      throw error;
    }
    return route(request, new URL(request.url), env, config, now);
  },
};

async function route(request: Request, url: URL, env: Env, config: NameServiceConfig, now: number): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === "/health") return json({ ok: true, service: "name", version: VERSION });
  if (path === "/__restore") return restore(request, env);
  // ENG-574: the nightly export the dl-test backup puller reads (Authorization: Bearer DL_EXPORT_TOKEN).
  if (path === EXPORT_PATH) {
    const limited = await spend(env, `export:ip:${clientIp(request, config)}`, EXPORT_LIMIT, now);
    if (limited) return limited;
    return exportName(request, env as Env & NameExportEnv, now);
  }
  if (!path.startsWith("/v1/")) return notFound(request, url);

  const rest = path.slice("/v1/".length);
  if (rest === "names" && request.method === "POST") return claim(request, env, config, now);

  const revoking = /^admin\/names\/([a-z0-9-]+)\/revoke$/.exec(rest);
  if (revoking && request.method === "POST") return revokeName(request, env, config, revoking[1]!, now);

  const match = /^names\/([a-z0-9-]+)(\/renew)?$/.exec(rest);
  if (match) {
    const name = match[1]!;
    if (match[2] !== undefined) {
      if (request.method === "POST") return renewName(request, env, config, name, now);
    } else if (request.method === "GET") {
      return getName(env, config, name, now);
    } else if (request.method === "DELETE") {
      return releaseName(request, env, config, name, now);
    }
  }
  return notFound(request, url);
}

/**
 * ENG-574's restore proof: replaces every Durable Object's tables with a backup document. It
 * exists only when `RESTORE_TOKEN` is set (never in production), and `scripts/restore.mjs`
 * calls it against a local `wrangler dev`.
 */
async function restore(request: Request, env: Env): Promise<Response> {
  const token = env.RESTORE_TOKEN;
  if (!token) return problem(404, "not-found", "Not found", "restore is not enabled.");
  if (request.method !== "POST") return problem(405, "method-not-allowed", "Method not allowed", "Use POST.");
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match || !timingSafeEqual(match[1]!, token)) return problem(401, "unauthorized", "Unauthorized", "Send Authorization: Bearer <RESTORE_TOKEN>.");

  let body: { service?: unknown; data?: unknown };
  try {
    body = JSON.parse(await request.text()) as typeof body;
  } catch {
    return problem(400, "invalid-json", "Invalid JSON", "The body must be one JSON object.");
  }
  if (body.service !== "name" || typeof body.data !== "object" || body.data === null) {
    return problem(400, "invalid-body", "Invalid body", "Expected {service: \"name\", data}.");
  }
  const document = body.data as NameBackupDocument;

  for (const [shard, tables] of Object.entries(document.index ?? {})) await env.INDEX_OBJECT.getByName(shard).importData({ tables });
  for (const [name, tables] of Object.entries(document.names ?? {})) await env.NAME_OBJECT.getByName(name).importData({ tables });
  for (const [day, tables] of Object.entries(document.audit ?? {})) await env.AUDIT.getByName(`audit-${day}`).importData({ tables });
  return json({ ok: true, service: "name", names: Object.keys(document.names ?? {}).length });
}

function notFound(request: Request, url: URL): Response {
  return problem(404, "not-found", "Not found", `${request.method} ${url.pathname} isn't a route.`);
}

async function claim(request: Request, env: Env, config: NameServiceConfig, now: number): Promise<Response> {
  const body = await request.text();
  let input: { name?: unknown; publicKey?: unknown; dnsTarget?: unknown };
  try {
    input = JSON.parse(body) as typeof input;
  } catch {
    return problem(400, "invalid-json", "Invalid JSON", "The body must be one JSON object.");
  }
  if (typeof input.name !== "string" || typeof input.publicKey !== "string" || typeof input.dnsTarget !== "string") {
    return problem(400, "invalid-body", "Invalid body", "Expected {name, publicKey, dnsTarget} as strings.");
  }
  const checked = validateName(input.name);
  if (!checked.ok) return problem(422, "invalid-name", "Invalid name", checked.reason);
  const target = validateDnsTarget(input.dnsTarget, config.zone);
  if (!target.ok) return problem(422, "invalid-dns-target", "Invalid DNS target", target.reason);

  const denied = await verifySignature(request, body, input.publicKey, env, now);
  if (denied) return denied;

  const limited = await spend(env, `claim:key:${input.publicKey}`, CLAIM_LIMIT, now)
    ?? await spend(env, `claim:ip:${clientIp(request, config)}`, CLAIM_LIMIT, now);
  if (limited) return limited;

  const object = env.NAME_OBJECT.getByName(checked.name);
  const result = await object.claim({ name: checked.name, ownerKey: input.publicKey, dnsTarget: target.target, now });
  if (!result.ok) {
    const taken = result.reason === "taken";
    return problem(
      409,
      taken ? "name-taken" : "name-quarantined",
      taken ? "Name taken" : "Name quarantined",
      taken
        ? `${checked.name} is leased until ${new Date(result.lease.leaseExpiresAt).toISOString()}.`
        : `${checked.name} was released and can't be claimed until ${new Date(result.lease.quarantineUntil ?? now).toISOString()}.`,
    );
  }

  await updateIndex(env, result.lease);
  await audit(env, now, input.publicKey, "claim", checked.name, result.lease.dnsTarget ?? "");
  return json(leaseView(result.lease, config.zone, { owner: true }), 201);
}

async function getName(env: Env, config: NameServiceConfig, name: string, now: number): Promise<Response> {
  const lease = await env.NAME_OBJECT.getByName(name).status(now);
  if (!lease) return problem(404, "name-not-found", "Name not found", `${name} has never been claimed.`);
  return json(leaseView(lease, config.zone));
}

async function renewName(request: Request, env: Env, config: NameServiceConfig, name: string, now: number): Promise<Response> {
  const object = env.NAME_OBJECT.getByName(name);
  const lease = await object.status(now);
  if (!lease) return problem(404, "name-not-found", "Name not found", `${name} has never been claimed.`);

  const denied = await verifySignature(request, await request.text(), lease.ownerKey, env, now);
  if (denied) return denied;
  if (!canRenew(lease)) return problem(409, "not-renewable", "Not renewable", `${name} is ${lease.status}.`);

  const renewed = await object.renew(now);
  await updateIndex(env, renewed);
  await audit(env, now, lease.ownerKey, "renew", name, renewed.status);
  return json(leaseView(renewed, config.zone, { owner: true }));
}

async function releaseName(request: Request, env: Env, config: NameServiceConfig, name: string, now: number): Promise<Response> {
  const object = env.NAME_OBJECT.getByName(name);
  const lease = await object.status(now);
  if (!lease) return problem(404, "name-not-found", "Name not found", `${name} has never been claimed.`);

  const denied = await verifySignature(request, await request.text(), lease.ownerKey, env, now);
  if (denied) return denied;

  const released = await object.release(now);
  await updateIndex(env, released);
  await audit(env, now, lease.ownerKey, "release", name, released.status);
  return json(leaseView(released, config.zone, { owner: true }));
}

/**
 * An admin takes a name away: `POST /v1/admin/names/:name/revoke` with
 * `Authorization: Bearer <ADMIN_TOKEN>`. The name loses its target and is quarantined for
 * 90 days. Without an ADMIN_TOKEN configured the admin API doesn't exist.
 */
async function revokeName(request: Request, env: Env, config: NameServiceConfig, name: string, now: number): Promise<Response> {
  const denied = checkAdmin(request, config);
  if (denied) return denied;

  const object = env.NAME_OBJECT.getByName(name);
  const lease = await object.status(now);
  if (!lease) return problem(404, "name-not-found", "Name not found", `${name} has never been claimed.`);
  if (lease.status === "revoked") return problem(409, "already-revoked", "Already revoked", `${name} is already revoked.`);

  const revoked = await object.revoke(now);
  await updateIndex(env, revoked);
  await audit(env, now, "admin", "revoke", name, `${lease.status} -> ${revoked.status}`);
  return json(leaseView(revoked, config.zone, { owner: true }));
}

/** Checks `Authorization: Bearer <ADMIN_TOKEN>` in constant time. Undefined when it holds. */
function checkAdmin(request: Request, config: NameServiceConfig): Response | undefined {
  if (!config.adminToken) {
    const url = new URL(request.url);
    return problem(404, "not-found", "Not found", `${request.method} ${url.pathname} isn't a route.`);
  }
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match || !timingSafeEqual(match[1]!, config.adminToken)) {
    return problem(401, "admin-token-required", "Admin token required", "Send Authorization: Bearer <ADMIN_TOKEN>.", {
      "www-authenticate": "Bearer",
    });
  }
  return undefined;
}

/**
 * Checks the `DL-Sig` header against `publicKey` and the request as sent. Returns a problem
 * response when it doesn't hold, or undefined when it does.
 */
async function verifySignature(request: Request, body: string, publicKey: string, env: Env, now: number): Promise<Response | undefined> {
  const signed = parseAuthorization(request.headers.get("authorization"));
  if (!signed) {
    return problem(401, "signature-required", "Signature required", "Send Authorization: DL-Sig keyId=…, ts=…, nonce=…, sig=…");
  }
  if (signed.keyId !== publicKey) {
    return problem(403, "wrong-key", "Wrong key", "This name belongs to a different server key.");
  }
  // `ts` is Unix seconds; `now` is milliseconds.
  if (!withinClockSkew(signed.timestamp, Math.floor(now / 1000))) {
    return problem(401, "clock-skew", "Timestamp out of range", "The request's ts is more than five minutes from this server's clock.");
  }
  const url = new URL(request.url);
  const canonical = canonicalRequest({
    method: request.method,
    path: url.pathname,
    query: url.search.slice(1),
    timestamp: signed.timestamp,
    nonce: signed.nonce,
    bodySha256: await sha256Hex(body),
  });
  if (!(await verifyEd25519(publicKey, signed.signature, canonical))) {
    return problem(401, "bad-signature", "Bad signature", "The signature doesn't match this request.");
  }
  const fresh = await env.RATE_LIMITER.getByName(`nonce:${publicKey}`).rememberNonce(signed.nonce, now + NONCE_TTL_MS);
  if (!fresh) return problem(409, "replay", "Replayed request", "That nonce was already used.");
  return undefined;
}

async function spend(env: Env, key: string, limit: { capacity: number; perHour: number }, now: number): Promise<Response | undefined> {
  const outcome = await env.RATE_LIMITER.getByName(key).spend(key, limit, 1, now);
  if (outcome.allowed) return undefined;
  return problem(429, "rate-limited", "Too many requests", `Try again in ${outcome.retryAfterSeconds} seconds.`, {
    "retry-after": String(outcome.retryAfterSeconds),
  });
}

async function updateIndex(env: Env, lease: Lease): Promise<void> {
  try {
    await env.INDEX_OBJECT.getByName(`index-${shardOf(lease.name)}`).upsert({
      name: lease.name,
      status: lease.status,
      ownerKey: lease.ownerKey,
      updatedAt: lease.updatedAt,
    });
  } catch (error) {
    // The index is a cache, but the name must not go missing from the backup (ENG-574): record
    // the gap so the nightly export names it in its header and exports it anyway.
    await bestEffort(() => env.INDEX_OBJECT.getByName(INDEX_GAPS_INSTANCE).recordIndexGap(lease.name, lease.updatedAt));
    throw error;
  }
  await bestEffort(() => env.INDEX_OBJECT.getByName(INDEX_GAPS_INSTANCE).clearIndexGap(lease.name));
}

async function audit(env: Env, now: number, actor: string, action: string, subject: string, detail: string): Promise<void> {
  await env.AUDIT.getByName(auditDayKey(now)).append({ at: now, actor, action, subject, detail });
  // Remember the day in the day index, so the export enumerates days rather than guessing (ENG-574).
  await bestEffort(() => env.INDEX_OBJECT.getByName(AUDIT_DAYS_INSTANCE).markAuditDay(new Date(now).toISOString().slice(0, 10), now));
}

/** Work whose failure must not fail the request: the index is a cache and the export repairs it. */
async function bestEffort(task: () => Promise<unknown>): Promise<void> {
  try {
    await task();
  } catch {
    // Nothing to do: the next write retries, and the export still covers the name.
  }
}

/**
 * The client's IP for per-network rate limits. Cloudflare sets `cf-connecting-ip` and
 * clients can't forge it there. `x-forwarded-for` is the client's own word unless a proxy
 * the operator runs rewrites it, so it's read only when TRUST_FORWARDED_FOR says so.
 * Without either, every such client shares one bucket; the per-key limit still applies.
 */
export function clientIp(request: Request, config: Pick<NameServiceConfig, "trustForwardedFor">): string {
  const connecting = request.headers.get("cf-connecting-ip")?.trim();
  if (connecting) return connecting;
  if (config.trustForwardedFor) {
    const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
  }
  return "unknown";
}

/**
 * The wire shape of a lease: ISO timestamps, and the zone filled in. `dnsTarget` (where the
 * owner's server is) goes only to callers who proved they own the name or are the admin; the
 * public status read leaves it out so leased servers can't be enumerated.
 */
export function leaseView(lease: Lease, zone: string, options: { owner?: boolean } = {}): Record<string, unknown> {
  return {
    name: lease.name,
    fqdn: fqdn(lease.name, zone),
    status: lease.status,
    ...(options.owner ? { dnsTarget: lease.dnsTarget } : {}),
    leaseExpiresAt: new Date(lease.leaseExpiresAt).toISOString(),
    ...(lease.graceExpiresAt === null ? {} : { graceExpiresAt: new Date(lease.graceExpiresAt).toISOString() }),
    ...(lease.quarantineUntil === null ? {} : { quarantineUntil: new Date(lease.quarantineUntil).toISOString() }),
  };
}
