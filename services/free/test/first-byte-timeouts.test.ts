import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { readFreeConfig } from "../src/config.js";
import { completion, createService, luminalUsage, MODEL, servedRecently, sse, type Service } from "./harness.js";

const BASE_ENV = { GITHUB_CLIENT_ID: "c", GITHUB_CLIENT_SECRET: "s", TOKEN_SIGNING_KEY: "x".repeat(32) };
const KEY = "or_test_secret";
const FIRST = {
  OPENRELAY_API_KEY: KEY,
  OPENRELAY_STATUS: "on",
  OPENRELAY_MODELS: MODEL,
  OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "100",
};

function rows(service: Service): Array<{ upstream: string; status: string }> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT upstream, status FROM requests ORDER BY id").all() as Array<{ upstream: string; status: string }>;
}

describe("First-byte timeouts (ENG-817)", () => {
  it("defaults streaming timeouts to 12 s (DeepInfra 20 s), keeping OpenAI at 30 s and Luminal at 12 s", () => {
    const config = readFreeConfig(BASE_ENV);
    assert.equal(config.openrelayFirstByteTimeoutSeconds, 12);
    assert.equal(config.deepinfraFirstByteTimeoutSeconds, 20);
    assert.equal(config.relaceFirstByteTimeoutSeconds, 12);
    assert.equal(config.inferactFirstByteTimeoutSeconds, 12);
    assert.equal(config.openaiFirstByteTimeoutSeconds, 30);
    assert.equal(config.luminalFirstByteTimeoutSeconds, 12);
  });

  it("defaults non-stream timeouts from measured p99 + margin: Open Relay 90 s, DeepInfra 12 s, Relace 12 s, Inferact 20 s", () => {
    const config = readFreeConfig(BASE_ENV);
    assert.equal(config.openrelayNonStreamTimeoutSeconds, 90);
    assert.equal(config.deepinfraNonStreamTimeoutSeconds, 12);
    assert.equal(config.relaceNonStreamTimeoutSeconds, 12);
    assert.equal(config.inferactNonStreamTimeoutSeconds, 20);
  });

  it("sets the streaming and non-stream timeouts in the production wrangler vars", () => {
    const raw = readFileSync(new URL("../wrangler.cloudflare.jsonc", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { vars: Record<string, string> };
    assert.equal(parsed.vars.OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS, "12");
    assert.equal(parsed.vars.OPENRELAY_NON_STREAM_TIMEOUT_SECONDS, "90");
    assert.equal(parsed.vars.DEEPINFRA_FIRST_BYTE_TIMEOUT_SECONDS, "20");
    assert.equal(parsed.vars.DEEPINFRA_NON_STREAM_TIMEOUT_SECONDS, "12");
    assert.equal(parsed.vars.INFERACT_FIRST_BYTE_TIMEOUT_SECONDS, "12");
    assert.equal(parsed.vars.INFERACT_NON_STREAM_TIMEOUT_SECONDS, "20");
    assert.equal(parsed.vars.RELACE_FIRST_BYTE_TIMEOUT_SECONDS, "12");
    assert.equal(parsed.vars.RELACE_NON_STREAM_TIMEOUT_SECONDS, "12");
  });

  it("applies the short timeout to streaming only: a slow non-stream reply succeeds while a slow stream times out and fails over", async () => {
    const service = await createService({
      OPEN_ADMISSION: "true",
      LUMINAL_API_KEY: KEY,
      ...FIRST,
      OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
      OPENRELAY_NON_STREAM_TIMEOUT_SECONDS: "5",
    });
    servedRecently(service, "openrelay");
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    const delayed = (body: Record<string, unknown>) =>
      new Promise<Response>((resolve) =>
        setTimeout(
          () =>
            resolve(
              body.stream
                ? sse([
                    JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }),
                    JSON.stringify({ choices: [], usage: luminalUsage(100, 10) }),
                  ])
                : completion(luminalUsage(100, 10)),
            ),
          150,
        ),
      );
    service.setOpenRelay(delayed);
    service.setLuminal((body) =>
      body.stream
        ? sse([
            JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }),
            JSON.stringify({ choices: [], usage: luminalUsage(100, 10) }),
          ])
        : completion(luminalUsage(100, 10)),
    );

    const nonStream = await service.request("POST", "/v1/chat/completions", {
      token,
      ip: "10.99.0.1",
      body: { model: MODEL, messages: [{ role: "user", content: "hello" }] },
    });
    assert.equal(nonStream.status, 200);
    await nonStream.text();
    assert.equal(service.calls.openrelay.length, 1);
    assert.equal(service.calls.luminal.length, 0);

    const streaming = await service.request("POST", "/v1/chat/completions", {
      token,
      ip: "10.99.0.2",
      body: { model: MODEL, messages: [{ role: "user", content: "hello" }], stream: true },
    });
    assert.equal(streaming.status, 200);
    await streaming.text();
    assert.equal(service.calls.openrelay.length, 2);
    assert.equal(service.calls.luminal.length, 1);
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [
      ["openrelay", "ok"],
      ["openrelay", "upstream_timeout"],
      ["luminal", "ok"],
    ]);
  });

  it("ENG-817/ENG-894: a non-stream request's failover budget uses its non-stream timeout, while a stream keeps the short budget", async () => {
    const service = await createService({
      OPEN_ADMISSION: "true",
      LUMINAL_API_KEY: KEY,
      ...FIRST,
      OPENRELAY_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
      OPENRELAY_NON_STREAM_TIMEOUT_SECONDS: "90",
      LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS: "12",
      LUMINAL_NON_STREAM_TIMEOUT_SECONDS: "12",
    });
    servedRecently(service, "openrelay");
    const token = (await service.signIn({ id: 100, login: "alice" })).access_token;
    // An upstream failure at 60 s is past the 45 s floor but inside the 102 s non-stream budget
    // (Open Relay 90 s + Luminal 12 s), so a non-stream request still fails over to Luminal.
    service.setOpenRelay(() => {
      service.clock.now += 60_000;
      return Response.json({ error: { type: "api_error" } }, { status: 503 });
    });
    service.setLuminal(() => completion(luminalUsage(100, 10)));
    const nonStream = await service.request("POST", "/v1/chat/completions", {
      token,
      ip: "10.99.1.1",
      body: { model: MODEL, messages: [{ role: "user", content: "hello" }] },
    });
    assert.equal(nonStream.status, 200, "the non-stream request fails over inside its own budget");
    await nonStream.text();
    assert.equal(service.calls.luminal.length, 1);
    // The same 60 s on a stream is past the 45 s streaming budget (Open Relay 0.05 s + Luminal
    // 12 s), so no second hop starts.
    const streaming = await service.request("POST", "/v1/chat/completions", {
      token,
      ip: "10.99.1.2",
      body: { model: MODEL, messages: [{ role: "user", content: "hello" }], stream: true },
    });
    assert.equal(streaming.status, 503);
    await streaming.text();
    assert.equal(service.calls.luminal.length, 1, "the stream does not start a second hop past its 45 s budget");
  });
});
