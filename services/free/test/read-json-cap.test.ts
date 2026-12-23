import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode } from "./harness.js";
import { DL } from "./paid-fixtures.js";

describe("readJson size cap on non-model routes (ENG-1066)", () => {
  it("refuses a JSON body over 1 MiB instead of parsing it", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" }, { userEmail: true });
    const MAX_JSON_BYTES = 1024 * 1024;
    const oversized = JSON.stringify({ email: "big@example.com", padding: "x".repeat(MAX_JSON_BYTES) });
    assert.ok(oversized.length > MAX_JSON_BYTES);
    const response = await service.request("POST", "/web/auth/email/start", { headers: DL, body: oversized });
    assert.equal(response.status, 400);
    assert.equal(await errorCode(response), "invalid_email");
    assert.equal(service.calls.userEmail.length, 0, "no code email was sent for the oversized body");
    // The same route still parses a normal-sized body.
    const small = await service.request("POST", "/web/auth/email/start", { headers: DL, body: { email: "small@example.com" } });
    assert.equal(small.status, 200, await small.clone().text());
  });
});
