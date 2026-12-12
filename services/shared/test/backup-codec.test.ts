import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MAGIC,
  checkBackupSize,
  decryptArchive,
  encryptArchive,
  gzip,
  importBackupKey,
  openBackup,
  sealBackup,
  sgtDate,
} from "../src/backup-codec.js";

/** The backup file's bytes: SGT date, gzip → AES-256-GCM round trip, and the size gate. */

const KEY = Buffer.from(Array.from({ length: 32 }, (_, index) => index)).toString("base64");
const OTHER_KEY = Buffer.from(Array.from({ length: 32 }, (_, index) => 255 - index)).toString("base64");

describe("sgtDate", () => {
  it("is the Singapore calendar date", () => {
    assert.equal(sgtDate(Date.parse("2026-12-10T15:59:00Z")), "2026-12-10"); // 23:59 SGT
    assert.equal(sgtDate(Date.parse("2026-12-10T16:00:00Z")), "2026-12-11"); // 00:00 SGT
    assert.equal(sgtDate(Date.parse("2026-12-11T00:20:00Z")), "2026-12-11"); // the cron's 08:20 SGT
  });
});

describe("backup file", () => {
  it("seals to DLBK1 + IV + ciphertext and opens again", async () => {
    const json = JSON.stringify({ version: 1, service: "free", hello: "world" });
    const { file, compressedBytes } = await sealBackup(json, KEY);
    assert.equal(Buffer.from(file.subarray(0, MAGIC.length)).toString(), MAGIC);
    assert.ok(compressedBytes > 0);
    assert.ok(file.length >= MAGIC.length + 12 + 16);
    assert.equal(await openBackup(file, KEY), json);
  });

  it("uses a fresh IV every time", async () => {
    const a = await sealBackup("{}", KEY);
    const b = await sealBackup("{}", KEY);
    assert.notDeepEqual([...a.file.subarray(5, 17)], [...b.file.subarray(5, 17)]);
  });

  it("refuses the wrong key and a tampered ciphertext", async () => {
    const { file } = await sealBackup('{"a":1}', KEY);
    const wrong = await importBackupKey(OTHER_KEY);
    await assert.rejects(() => decryptArchive(file, wrong));
    const tampered = new Uint8Array(file);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    const right = await importBackupKey(KEY);
    await assert.rejects(() => decryptArchive(tampered, right));
  });

  it("refuses a non-DLBK1 file and a key that is not 32 bytes", async () => {
    const right = await importBackupKey(KEY);
    await assert.rejects(() => decryptArchive(new TextEncoder().encode("not a backup at all, definitely"), right));
    await assert.rejects(() => importBackupKey(Buffer.from("short").toString("base64")), /32 bytes/);
  });

  it("gzip shrinks and computes the gate's measure", async () => {
    const text = "x".repeat(50_000);
    const gz = await gzip(new TextEncoder().encode(text));
    assert.ok(gz.length < text.length / 10);
  });
});

describe("checkBackupSize", () => {
  const big = 30 * 1024;
  it("refuses 0 records", () => {
    assert.deepEqual(checkBackupSize({ unit: "people", count: 0, lastGoodCount: 100, compressedBytes: big }), { ok: false, reason: "0 people exported" });
  });
  it("refuses 89% of the last good count and allows 90%", () => {
    assert.equal(checkBackupSize({ unit: "people", count: 89, lastGoodCount: 100, compressedBytes: big }).ok, false);
    assert.equal(checkBackupSize({ unit: "people", count: 90, lastGoodCount: 100, compressedBytes: big }).ok, true);
  });
  it("refuses a gzip under 20 KB and allows exactly 20 KB", () => {
    assert.equal(checkBackupSize({ unit: "people", count: 10, lastGoodCount: null, compressedBytes: 20 * 1024 - 1 }).ok, false);
    assert.equal(checkBackupSize({ unit: "people", count: 10, lastGoodCount: null, compressedBytes: 20 * 1024 }).ok, true);
  });
  it("does not apply the 90% rule on the first run", () => {
    assert.equal(checkBackupSize({ unit: "people", count: 1, lastGoodCount: null, compressedBytes: big }).ok, true);
  });
});
