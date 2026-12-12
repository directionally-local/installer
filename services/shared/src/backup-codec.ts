/**
 * The bytes of a backup file (ENG-574): gzip → AES-256-GCM → "DLBK1".
 *
 * File format, version 1 (self-describing so a restore can be written years from now):
 *
 *   "DLBK1" | 12-byte IV | AES-256-GCM ciphertext (the tag is appended by Web Crypto)
 *
 * The plaintext under the ciphertext is the gzipped NDJSON export. Compress first, then encrypt:
 * the ciphertext gets no bigger than the gzip.
 *
 * Nothing in the Workers encrypts or uploads: the export endpoint streams gzipped NDJSON, and
 * `scripts/backup-crypto.mjs` (run nightly by `scripts/backup-pull.py` on dl-test) encrypts it
 * with `encryptArchive` and uploads the result. The size gate lives in the puller, not here.
 */

export const MAGIC = "DLBK1";
export const IV_BYTES = 12;

/** The SGT calendar date (`YYYY-MM-DD`) of a moment. */
export function sgtDate(now: number): string {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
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
