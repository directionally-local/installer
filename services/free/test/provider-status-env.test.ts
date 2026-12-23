import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, servedRecently, type Service } from "./harness.js";
import { readFreeConfig } from "../src/config.js";
import { invalidProviderStatusMessage } from "../src/providers.js";

/**
 * ENG-383: an invalid optional-provider status env var (e.g. AUTOLOOPS_STATUS="true") must pause
 * that provider and log a warning, never fail every request with 500.
 */

const BASE_ENV = { OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
const STATUS_ENVS = [
  "OPENRELAY_STATUS",
  "DEEPINFRA_STATUS",
  "RELACE_STATUS",
  "INFERACT_STATUS",
  "FIREWORKS_STATUS",
  "OPENROUTER_STATUS",
  "AUTOLOOPS_STATUS",
] as const;

let ips = 0;
const ip = () => `10.31.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

/** Captures `console.warn` lines while `run` runs. */
async function captureWarnings<T>(run: () => Promise<T> | T): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    const result = await run();
    return { result, lines };
  } finally {
    console.warn = original;
  }
}

describe("Provider status env (ENG-383)", () => {
  it("has the documented defaults and reads valid values", () => {
    const config = readFreeConfig(BASE_ENV);
    assert.equal(config["providerStatus.autoloops"], "paused");
    assert.equal(config["providerStatus.fireworks"], "on");
    assert.equal(config["providerStatus.openrouter"], "paused");
    assert.equal(readFreeConfig({ ...BASE_ENV, OPENRELAY_STATUS: "on" })["providerStatus.openrelay"], "on");
    assert.equal(readFreeConfig({ ...BASE_ENV, OPENRELAY_STATUS: " PAUSED " })["providerStatus.openrelay"], "paused");
  });

  it("pauses and warns once for AUTOLOOPS_STATUS=true", async () => {
    const { result: config, lines } = await captureWarnings(() => readFreeConfig({ ...BASE_ENV, AUTOLOOPS_STATUS: "true" }));
    assert.equal(config["providerStatus.autoloops"], "paused");
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /AUTOLOOPS_STATUS must be "on" or "paused" \(got "true"\); pausing that provider\./);
  });

  it("pauses an on default for FIREWORKS_STATUS=yes", async () => {
    const { result: config, lines } = await captureWarnings(() => readFreeConfig({ ...BASE_ENV, FIREWORKS_STATUS: "yes" }));
    assert.equal(config["providerStatus.fireworks"], "paused");
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /FIREWORKS_STATUS must be "on" or "paused" \(got "yes"\); pausing that provider\./);
  });

  it("never throws for any of the seven status env vars with a bad value", async () => {
    for (const name of STATUS_ENVS) {
      const { result: config, lines } = await captureWarnings(() => readFreeConfig({ ...BASE_ENV, [name]: "maybe" }));
      const key = `providerStatus.${name.replace(/_STATUS$/, "").toLowerCase()}`;
      const status = config[key as keyof typeof config];
      assert.equal(status, "paused", `${name}: ${String(status)}`);
      assert.equal(lines.length, 1);
      assert.equal(lines[0], invalidProviderStatusMessage(name, "maybe"));
    }
  });

  it("serves /v1/plans and chat with AUTOLOOPS_STATUS=true instead of 500", async () => {
    const { result, lines } = await captureWarnings(async () => {
      const service: Service = await createService({
        OPEN_ADMISSION: "true",
        OPENAI_API_KEY: "sk_test_dummy",
        LUMINAL_API_KEY: "luminal_test_dummy",
        AUTOLOOPS_STATUS: "true",
      });
      const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
      const plans = await service.request("GET", "/v1/plans", { token, ip: ip() });
      const chat = await service.request("POST", "/v1/chat/completions", {
        token,
        ip: ip(),
        body: { model: MODEL, messages: [{ role: "user", content: "hello" }] },
      });
      return { service, plans, chat };
    });
    assert.equal(result.plans.status, 200);
    assert.equal(result.chat.status, 200);
    servedRecently(result.service, "luminal");
    assert.ok(lines.some((line) => /AUTOLOOPS_STATUS must be "on" or "paused" \(got "true"\); pausing that provider\./.test(line)));
  });
});
