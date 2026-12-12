#!/usr/bin/env node
/**
 * ENG-574: thin CLI over services/shared/src/backup-codec.ts so dl-test encrypts and
 * decrypts DLBK1 archives with the same code the Workers serve. No copies of the crypto.
 *
 *   BACKUP_CODEC_PATH=<repo>/services/shared/src/backup-codec.ts \
 *     node --experimental-strip-types scripts/backup-crypto.mjs encrypt <in.gz> <out.enc> <key-file>
 *
 * Prints one JSON line on stdout: {"bytes": N, "sha256": "..."}. Never prints the key.
 */

import { createHash } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const codecPath =
  process.env.BACKUP_CODEC_PATH ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "services", "shared", "src", "backup-codec.ts");

const [command, input, output, keyFile] = process.argv.slice(2);
if (!command || !input || !output || !keyFile) {
  console.error("usage: backup-crypto.mjs <encrypt|decrypt> <in> <out> <key-file>");
  process.exit(2);
}

function report(bytes, buffer) {
  console.log(JSON.stringify({ bytes, sha256: createHash("sha256").update(buffer).digest("hex") }));
}

try {
  const codec = await import(pathToFileURL(resolve(codecPath)).href);
  const keyBase64 = (await readFile(keyFile, "utf8")).trim();
  const key = await codec.importBackupKey(keyBase64);
  const inputBytes = new Uint8Array(await readFile(input));

  if (command === "encrypt") {
    // The caller has already gzipped the export; the format is gzip-first, then AES-GCM.
    const file = await codec.encryptArchive(inputBytes, key);
    await writeFile(output, file, { mode: 0o600 });
    await chmod(output, 0o600);
    report(file.length, file);
  } else if (command === "decrypt") {
    const plain = await codec.decryptArchive(inputBytes, key);
    await writeFile(output, plain, { mode: 0o600 });
    await chmod(output, 0o600);
    report(plain.length, plain);
  } else {
    console.error(`unknown command: ${command}`);
    process.exit(2);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
