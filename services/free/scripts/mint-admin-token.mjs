#!/usr/bin/env node
// ENG-802: mint a short-lived admin bearer token for CI (the staging seed and the smoke's admin
// read) from the Worker's TOKEN_SIGNING_KEY. Same token POST /admin/session and the dashboard
// sign-in issue: an HS256 JWT (1 hour) signed with the "jwt" subkey of TOKEN_SIGNING_KEY
// (HKDF-SHA256, services/shared/src/keys.ts), typ "admin", for a GitHub id in ADMIN_GITHUB_IDS.
//
//   node services/free/scripts/mint-admin-token.mjs --out=SMOKE_ADMIN_TOKEN \
//     --key-env=ADMIN_SIGNING_KEY --id-env=ADMIN_GITHUB_ID --login-env=ADMIN_LOGIN
//
// Prints "<OUT>=<token>" on stdout when the key env is set, for `>> "$GITHUB_ENV"`. Prints
// nothing (exit 0) when the key env is empty, so an environment that uses
// SMOKE_ADMIN_REFRESH_TOKEN instead of a signing key is unaffected. The key and the token are
// never printed to stderr.

import { createHmac, hkdfSync, randomBytes } from "node:crypto";

/** Must match ISSUER in services/free/src/app.ts. */
export const ISSUER = "directionallylocal-free";
/** HKDF salt and info for the JWT subkey (services/shared/src/keys.ts). */
export const SUBKEY_SALT = "directionally-local subkey v1";
export const SUBKEY_INFO = "jwt";
/** Admin session tokens live one hour (ADMIN_SESSION_TTL_S in services/free/src/app.ts). */
export const ADMIN_TTL_SECONDS = 3600;

/** The 32-byte HS256 key for a TOKEN_SIGNING_KEY: HKDF-SHA256, the "jwt" subkey. */
export function jwtSigningKey(signingKey) {
  if (typeof signingKey !== "string" || Buffer.byteLength(signingKey, "utf8") < 32) {
    throw new Error("the signing key must be at least 32 bytes");
  }
  return Buffer.from(hkdfSync("sha256", Buffer.from(signingKey, "utf8"), Buffer.from(SUBKEY_SALT, "utf8"), Buffer.from(SUBKEY_INFO, "utf8"), 32));
}

function base64url(input) {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * A typ-"admin" JWT for `githubId`/`login`, signed with the "jwt" subkey of `signingKey`.
 * `sid` is a fresh session id: adminSession accepts it while the account has not revoked it.
 */
export function signAdminToken({ signingKey, githubId, login, nowSeconds = Math.floor(Date.now() / 1000), ttlSeconds = ADMIN_TTL_SECONDS, sid }) {
  const id = Number(githubId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`githubId must be a positive integer (got ${JSON.stringify(githubId)})`);
  if (typeof login !== "string" || login.length === 0) throw new Error("login is required");
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const claims = { iss: ISSUER, typ: "admin", sub: String(id), login, sid: sid ?? `ci_${randomBytes(16).toString("hex")}`, iat: nowSeconds, exp: nowSeconds + ttlSeconds };
  const payload = base64url(JSON.stringify(claims));
  const signature = createHmac("sha256", jwtSigningKey(signingKey)).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${base64url(signature)}`;
}

export function parseArgs(argv) {
  const args = { out: "SMOKE_ADMIN_TOKEN", keyEnv: "ADMIN_SIGNING_KEY", idEnv: "ADMIN_GITHUB_ID", loginEnv: "ADMIN_LOGIN", help: false };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg.startsWith("--out=")) args.out = arg.slice("--out=".length);
    else if (arg.startsWith("--key-env=")) args.keyEnv = arg.slice("--key-env=".length);
    else if (arg.startsWith("--id-env=")) args.idEnv = arg.slice("--id-env=".length);
    else if (arg.startsWith("--login-env=")) args.loginEnv = arg.slice("--login-env=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`mint-admin-token: ${error.message}`);
    process.exit(2);
  }
  if (args.help) {
    console.log("Usage: node services/free/scripts/mint-admin-token.mjs [--out=ENV_NAME] [--key-env=NAME] [--id-env=NAME] [--login-env=NAME]");
    return;
  }
  const signingKey = String(process.env[args.keyEnv] ?? "").trim();
  if (!signingKey) return; // no signing key configured: nothing to mint
  const githubId = String(process.env[args.idEnv] ?? "").trim();
  const login = String(process.env[args.loginEnv] ?? "").trim();
  try {
    const token = signAdminToken({ signingKey, githubId, login });
    process.stdout.write(`${args.out}=${token}\n`);
  } catch (error) {
    console.error(`mint-admin-token: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1].startsWith("/") ? "" : `${process.cwd()}/`}${process.argv[1]}`).href : "";
if (process.argv[1] && import.meta.url === invokedPath) {
  main();
}
