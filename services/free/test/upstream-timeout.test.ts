import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { createService, luminalUsage, MODEL, type Service } from "./harness.js";

/**
 * A stalled upstream must give up at its first-byte timeout and let the next upstream serve the
 * same model, not hang the person on a long wait (ENG-351: Luminal's 30 s wait).
 */

const KIMI = "moonshotai/kimi-k3.1-pro";
let ips = 0;
const ip = () => `10.15.${Math.floor(++ips / 250) % 250}.${ips % 250}`;

function answer(): Response {
  return Response.json({ id: "x", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }], usage: luminalUsage(100, 10) });
}

function rows(service: Service): Array<{ upstream: string; status: string }> {
  service.directory();
  const db = (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
  return db.prepare("SELECT upstream, status FROM requests ORDER BY id").all() as Array<{ upstream: string; status: string }>;
}

describe("Luminal's first-byte timeout", () => {
  it("fails over within the timeout when Luminal stalls, instead of hanging", async () => {
    const service = await createService({
      OPEN_ADMISSION: "true",
      LUMINAL_API_KEY: "lum-test",
      LUMINAL_FIRST_BYTE_TIMEOUT_SECONDS: "0.05",
      OPENRELAY_API_KEY: "or_test_secret",
      OPENRELAY_STATUS: "on",
      OPENRELAY_MODELS: `${MODEL},${KIMI}`,
      OPENRELAY_FIRST_CHOICE_PERCENT_DEEPSEEK_V4_1_FLASH: "0",
    });
    service.setOpenRelay(() => answer());
    // Luminal never sends a first byte: the request must give up at the timeout and hand the
    // same model to the next upstream, not wait for the old 30 s.
    service.setLuminal(() => new Promise<Response>(() => undefined));
    const token = (await service.signIn({ id: 501, login: "p501" })).access_token;
    const started = Date.now();
    const response = await service.request("POST", "/v1/chat/completions", { token, ip: ip(), body: { model: MODEL, messages: [{ role: "user", content: "hello" }] } });
    await response.text();
    assert.equal(response.status, 200);
    assert.ok(Date.now() - started < 5_000, "failed over at the timeout, not the default");
    assert.deepEqual(rows(service).map((row) => [row.upstream, row.status]), [["luminal", "upstream_timeout"], ["openrelay", "ok"]]);
  });
});
