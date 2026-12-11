/**
 * The bytes of a backup file and its upload (ENG-574): JSON → gzip → AES-256-GCM → S3 PUT.
 *
 * File format, version 1 (self-describing so a restore can be written years from now):
 *
 *   "DLBK1" | 12-byte IV | AES-256-GCM ciphertext (the tag is appended by Web Crypto)
 *
 * The plaintext under the ciphertext is gzip-compressed JSON. Compress first, then encrypt: the
 * gzip is what the size gate measures, and the ciphertext gets no bigger than the gzip.
 *
 * The encryption key (`BACKUP_ENC_KEY`, 32 bytes base64) never leaves the Worker or Sina's
 * password manager. The bucket key (`free/YYYY-MM-DD.json.gz`, `name/YYYY-MM-DD.json.gz`) holds
 * the SGT date of the run.
 */

import { sha256BytesHex, signAwsRequest } from "./sigv4.js";

export const MAGIC = "DLBK1";
export const IV_BYTES = 12;
export const MIN_BACKUP_BYTES = 20 * 1024;

/** The SGT calendar date (`YYYY-MM-DD`) of a moment. */
export function sgtDate(now: number): string {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** gzip a byte string with the runtime's own `CompressionStream`. */
export async function gzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** gunzip a byte string with the runtime's own `DecompressionStream`. */
export async function gunzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.trim());
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index);
  return out;
}

/** The `BACKUP_ENC_KEY` secret as an AES-GCM key. Throws when it isn't 32 bytes of base64. */
export async function importBackupKey(base64: string): Promise<CryptoKey> {
  const raw = decodeBase64(base64);
  if (raw.length !== 32) throw new Error("BACKUP_ENC_KEY must be 32 bytes, base64.");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** `"DLBK1"` + IV + ciphertext, from plaintext bytes. */
export async function encryptArchive(plain: Uint8Array<ArrayBuffer>, key: CryptoKey, iv?: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const nonce = iv ?? crypto.getRandomValues(new Uint8Array(IV_BYTES));
  if (nonce.length !== IV_BYTES) throw new Error(`The IV must be ${IV_BYTES} bytes.`);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plain));
  const file = new Uint8Array(MAGIC.length + IV_BYTES + ciphertext.length);
  file.set(new TextEncoder().encode(MAGIC), 0);
  file.set(nonce, MAGIC.length);
  file.set(ciphertext, MAGIC.length + IV_BYTES);
  return file;
}

/** The plaintext bytes of a `"DLBK1"` file. Throws when the prefix, length or tag is wrong. */
export async function decryptArchive(file: Uint8Array<ArrayBuffer>, key: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  if (file.length < MAGIC.length + IV_BYTES + 16) throw new Error("Not a DLBK1 archive: too short.");
  if (new TextDecoder().decode(file.slice(0, MAGIC.length)) !== MAGIC) throw new Error("Not a DLBK1 archive: bad prefix.");
  const iv = file.slice(MAGIC.length, MAGIC.length + IV_BYTES);
  const ciphertext = file.slice(MAGIC.length + IV_BYTES);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext));
}

/** JSON text → gzip → AES-GCM. `compressedBytes` is the gzip size the size gate looks at. */
export async function sealBackup(json: string, encKeyBase64: string): Promise<{ file: Uint8Array<ArrayBuffer>; compressedBytes: number }> {
  const compressed = await gzip(new TextEncoder().encode(json));
  const key = await importBackupKey(encKeyBase64);
  return { file: await encryptArchive(compressed, key), compressedBytes: compressed.length };
}

/** JSON text → gzip → AES-GCM, opened again. The restore tool's path, and the test's. */
export async function openBackup(file: Uint8Array<ArrayBuffer>, encKeyBase64: string): Promise<string> {
  const key = await importBackupKey(encKeyBase64);
  return new TextDecoder().decode(await gunzip(await decryptArchive(file, key)));
}

export type SizeGate = { ok: true } | { ok: false; reason: string };

/**
 * Refuses to upload a backup that is absurdly small: 0 records, under 90% of the last good
 * count, or a gzip under 20 KB. A wiped or half-broken export must not overwrite the good
 * nightly copies (and Object Lock would keep it around for 35 days anyway).
 */
export function checkBackupSize(input: { unit: string; count: number; lastGoodCount: number | null; compressedBytes: number }): SizeGate {
  if (input.count <= 0) return { ok: false, reason: `0 ${input.unit} exported` };
  if (input.lastGoodCount !== null && input.count < input.lastGoodCount * 0.9) {
    return { ok: false, reason: `only ${input.count} ${input.unit}, under 90% of the last good ${input.lastGoodCount}` };
  }
  if (input.compressedBytes < MIN_BACKUP_BYTES) {
    return { ok: false, reason: `compressed to ${input.compressedBytes} bytes, under 20 KB` };
  }
  return { ok: true };
}

// ─── S3 ──────────────────────────────────────────────────────────────────────

export interface ObjectStore {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface BackupSecrets {
  encKey: string;
  store: ObjectStore;
}

/**
 * Reads the backup secrets from the Worker env. Returns the names of the ones that are missing
 * instead of throwing, so the cron can say which secret to set.
 */
export function readBackupSecrets(env: Record<string, unknown>): { ok: true; value: BackupSecrets } | { ok: false; missing: string[] } {
  const text = (name: string): string | undefined => {
    const value = env[name];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const encKey = text("BACKUP_ENC_KEY");
  const accessKeyId = text("BACKUP_S3_ACCESS_KEY_ID");
  const secretAccessKey = text("BACKUP_S3_SECRET_ACCESS_KEY");
  const missing: string[] = [];
  if (!encKey) missing.push("BACKUP_ENC_KEY");
  if (!accessKeyId) missing.push("BACKUP_S3_ACCESS_KEY_ID");
  if (!secretAccessKey) missing.push("BACKUP_S3_SECRET_ACCESS_KEY");
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    value: {
      encKey: encKey!,
      store: {
        bucket: text("BACKUP_S3_BUCKET") ?? "dl-user-data-backup",
        region: "us-east-1",
        accessKeyId: accessKeyId!,
        secretAccessKey: secretAccessKey!,
      },
    },
  };
}

function encodeKey(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
}

/** Virtual-hosted-style S3 URL for a key (path-style off, as the ticket asks). */
export function objectUrl(store: Pick<ObjectStore, "bucket" | "region">, key: string): string {
  return `https://${store.bucket}.s3.${store.region}.amazonaws.com/${encodeKey(key)}`;
}

/** Signs and PUTs the encrypted file. Returns the HTTP status and URL; never throws on a non-2xx. */
export async function putBackupObject(input: {
  store: ObjectStore;
  key: string;
  body: Uint8Array<ArrayBuffer>;
  fetcher: (input: string, init?: RequestInit) => Promise<Response>;
  now?: Date;
}): Promise<{ ok: boolean; status: number; url: string }> {
  const url = objectUrl(input.store, input.key);
  const payloadHash = await sha256BytesHex(input.body);
  const signed = await signAwsRequest({
    accessKeyId: input.store.accessKeyId,
    secretAccessKey: input.store.secretAccessKey,
    region: input.store.region,
    service: "s3",
    method: "PUT",
    url,
    headers: { "content-type": "application/octet-stream" },
    payloadHash,
    ...(input.now ? { now: input.now } : {}),
  });
  const response = await input.fetcher(url, { method: "PUT", headers: signed.headers, body: input.body });
  return { ok: response.ok, status: response.status, url };
}

/** `SLACK_ALERT_WEBHOOK_URL`, when set. Read separately so a missing backup secret still alerts. */
export function readAlertWebhook(env: Record<string, unknown>): string | undefined {
  const value = env.SLACK_ALERT_WEBHOOK_URL;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** One line to `SLACK_ALERT_WEBHOOK_URL`. Never throws, never includes user data or keys. */
export async function postBackupAlert(webhookUrl: string | undefined, line: string, fetcher: (input: string, init?: RequestInit) => Promise<Response>): Promise<void> {
  if (!webhookUrl) {
    console.error(line);
    return;
  }
  try {
    await fetcher(webhookUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: line }) });
  } catch {
    console.error(line);
  }
}
