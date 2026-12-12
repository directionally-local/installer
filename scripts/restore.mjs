#!/usr/bin/env node
/**
 * Restore one night's backup into a local Worker and print its record count (ENG-574, Sina's
 * proof point 5). It never touches production: `/__restore` exists only when RESTORE_TOKEN is
 * set, and this tool points at a local `wrangler dev` by default.
 *
 * Usage:
 *
 *   # 1. In one terminal, run the service locally with a restore token:
 *   RESTORE_TOKEN=dev-restore npx wrangler dev -c services/free/wrangler.jsonc --local --port 8787
 *   #    (the free service; use services/name for the name service)
 *   # 2. In another:
 *   BACKUP_S3_READ_ACCESS_KEY_ID=... BACKUP_S3_READ_SECRET_ACCESS_KEY=... BACKUP_ENC_KEY=... \
 *     BACKUP_S3_BUCKET=<bucket> node scripts/restore.mjs free 2026-12-11
 *
 * Environment:
 *   BACKUP_S3_READ_ACCESS_KEY_ID   the read-only IAM user's access key id (s3:GetObject)
 *   BACKUP_S3_READ_SECRET_ACCESS_KEY   its secret
 *   BACKUP_ENC_KEY                 the same 32-byte base64 key the backup puller encrypts with
 *   BACKUP_S3_BUCKET               the backup bucket (no default; never committed)
 *   RESTORE_TOKEN                  must match the local Worker's RESTORE_TOKEN
 *   RESTORE_URL                    default http://127.0.0.1:8787
 *
 * Nothing secret is printed. The script exits non-zero on any failure.
 *
 * The object is DLBK1 (gzip of NDJSON: a header line, then one line per Durable Object), written
 * by the nightly puller: `user-data/<SGT date>/<service>.json.gz.enc` (docs/backups.md). The
 * SigV4 GET is written out here because a plain `.mjs` cannot import the Worker's TypeScript;
 * S3 requires `x-amz-content-sha256` (the empty-body hash) in SignedHeaders for a GET.
 */

import { createHash, createHmac, webcrypto } from "node:crypto";
import { gunzipSync } from "node:zlib";

const service = process.argv[2];
const date = process.argv[3];
if ((service !== "free" && service !== "name") || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) {
  console.error("usage: node scripts/restore.mjs <free|name> <YYYY-MM-DD>");
  process.exit(2);
}

const env = process.env;
const accessKeyId = env.BACKUP_S3_READ_ACCESS_KEY_ID;
const secretAccessKey = env.BACKUP_S3_READ_SECRET_ACCESS_KEY;
const encKeyBase64 = env.BACKUP_ENC_KEY;
const restoreToken = env.RESTORE_TOKEN;
const restoreUrl = (env.RESTORE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const bucket = env.BACKUP_S3_BUCKET;
const region = "us-east-1";

const missing = [
  ["BACKUP_S3_READ_ACCESS_KEY_ID", accessKeyId],
  ["BACKUP_S3_READ_SECRET_ACCESS_KEY", secretAccessKey],
  ["BACKUP_ENC_KEY", encKeyBase64],
  ["BACKUP_S3_BUCKET", bucket],
  ["RESTORE_TOKEN", restoreToken],
]
  .filter(([, value]) => !value)
  .map(([name]) => name);
if (missing.length > 0) {
  console.error(`missing ${missing.join(", ")}`);
  process.exit(2);
}

const key = `user-data/${date}/${service}.json.gz.enc`;
const objectUrl = `https://${bucket}.s3.${region}.amazonaws.com/${key
  .split("/")
  .map((segment) => encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
  .join("/")}`;

const file = await fetchObject(objectUrl);
const text = await openBackup(file);

// The export is NDJSON: the header line, then one object line per Durable Object.
let lines;
try {
  lines = text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
} catch (error) {
  console.error(`the object at ${key} is not NDJSON: ${error instanceof Error ? error.message : "parse failed"}`);
  process.exit(1);
}
const header = lines.shift();
const objects = lines;
if (!header || header.type !== "header" || header.service !== service) {
  console.error(`the object at ${key} does not start with a ${service} header`);
  process.exit(1);
}
if (objects.length === 0 || objects.some((object) => !object || object.type !== "object")) {
  console.error(`the object at ${key} has missing or malformed object lines`);
  process.exit(1);
}

const response = await fetch(`${restoreUrl}/__restore`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${restoreToken}` },
  body: JSON.stringify({ service, header, objects }),
});
const result = await response.json().catch(() => ({ error: `HTTP ${response.status}, not JSON` }));
if (!response.ok) {
  console.error(`restore failed: ${JSON.stringify(result)}`);
  process.exit(1);
}

const count = service === "free" ? result.people : result.names;
console.log(`${service} ${date}: restored into ${restoreUrl}`);
console.log(`  object: ${key} (${file.length} bytes, ${objects.length} objects, ${JSON.stringify(header.counts)} counted at export)`);
console.log(`  records in the restored Worker: ${count}`);
console.log(`  ${JSON.stringify(result)}`);

// ─── S3 GET (SigV4) ──────────────────────────────────────────────────────────

async function fetchObject(url) {
  const amz = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const host = new URL(url).host;
  // S3 requires the body hash header on a GET too: SignedHeaders must cover it.
  const emptyHash = createHash("sha256").update("").digest("hex");
  const headers = { host, "x-amz-content-sha256": emptyHash, "x-amz-date": amz };
  const signed = signedHeaders(headers);
  const canonicalRequest = ["GET", canonicalUri(new URL(url).pathname), "", signed.block, signed.list, emptyHash].join("\n");
  const scope = `${amz.slice(0, 8)}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amz, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
  const kDate = hmac(Buffer.from("AWS4" + secretAccessKey), amz.slice(0, 8));
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmac(kSigning, stringToSign).toString("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signed.list}, Signature=${signature}`;

  const response = await fetch(url, { method: "GET", headers: { "x-amz-content-sha256": emptyHash, "x-amz-date": amz, authorization } });
  if (!response.ok) {
    console.error(`GET ${url} -> HTTP ${response.status}`);
    process.exit(1);
  }
  return new Uint8Array(await response.arrayBuffer());
}

function hmac(keyBytes, message) {
  return createHmac("sha256", keyBytes).update(message).digest();
}

function uriEncode(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalUri(pathname) {
  if (!pathname) return "/";
  return pathname
    .split("/")
    .map((segment) => {
      try {
        return uriEncode(decodeURIComponent(segment));
      } catch {
        return uriEncode(segment);
      }
    })
    .join("/");
}

function signedHeaders(headers) {
  const entries = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase().trim(), String(value).trim().replace(/\s+/g, " ")])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    block: entries.map(([name, value]) => `${name}:${value}\n`).join(""),
    list: entries.map(([name]) => name).join(";"),
  };
}

// ─── decrypt + gunzip ────────────────────────────────────────────────────────

async function openBackup(file) {
  if (file.length < 5 + 12 + 16) throw new Error("not a DLBK1 archive: too short");
  if (Buffer.from(file.subarray(0, 5)).toString() !== "DLBK1") throw new Error("not a DLBK1 archive: bad prefix");
  const iv = file.subarray(5, 17);
  const ciphertext = file.subarray(17);
  const cryptoKey = await webcrypto.subtle.importKey("raw", Buffer.from(encKeyBase64, "base64"), { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = new Uint8Array(await webcrypto.subtle.decrypt({ name: "AES-GCM", iv }, cryptoKey, ciphertext));
  return gunzipSync(Buffer.from(plain)).toString("utf8");
}
