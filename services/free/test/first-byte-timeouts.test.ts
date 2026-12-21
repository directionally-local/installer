import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFreeConfig } from "../src/config.js";

const BASE_ENV = { GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };

describe("First-byte timeouts (ENG-817)", () => {
  it("defaults the active standard providers to 12 s, keeping OpenAI at 30 s and Luminal at 12 s", () => {
    const config = readFreeConfig(BASE_ENV);
    assert.equal(config.openrelayFirstByteTimeoutSeconds, 12);
    assert.equal(config.deepinfraFirstByteTimeoutSeconds, 12);
    assert.equal(config.relaceFirstByteTimeoutSeconds, 12);
    assert.equal(config.inferactFirstByteTimeoutSeconds, 12);
    assert.equal(config.openaiFirstByteTimeoutSeconds, 30);
    assert.equal(config.luminalFirstByteTimeoutSeconds, 12);
  });

  it("sets the four standard provider timeouts to 12 s in the production wrangler vars", () => {
    const raw = readFileSync(new URL("../wrangler.cloudflare.jsonc", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { vars: Record<string, string> };
    assert.equal(parsed.vars.OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS, "12");
    assert.equal(parsed.vars.DEEPINFRA_FIRST_BYTE_TIMEOUT_SECONDS, "12");
    assert.equal(parsed.vars.INFERACT_FIRST_BYTE_TIMEOUT_SECONDS, "12");
    assert.equal(parsed.vars.RELACE_FIRST_BYTE_TIMEOUT_SECONDS, "12");
  });
});
