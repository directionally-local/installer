import { describe, it } from "node:test";
import assert from "node:assert/strict";
// app.js imports cloudflare:workers, which the harness maps once it has loaded.
import "./harness.js";

const { directory, directoryRetryDelays, isDoOverloadError, retryDoOverload } = await import("../src/app.js");

const OVERLOAD = "Durable Object is overloaded. Requests queued for too long.";

describe("ENG-1180 Directory DO overload retry", () => {
  it("exports the default retry delays", () => {
    assert.deepEqual(directoryRetryDelays, [200, 400, 800, 1500, 2500, 3500]);
  });

  it("recognises the overload error case-insensitively and nothing else", () => {
    assert.equal(isDoOverloadError(new Error(OVERLOAD)), true);
    assert.equal(isDoOverloadError(new Error("durable object is OVERLOADED")), true);
    assert.equal(isDoOverloadError(new Error("boom")), false);
    assert.equal(isDoOverloadError(new Error("Durable Object is busy")), false);
    assert.equal(isDoOverloadError("not an error"), false);
  });

  it("retries the overload error and returns the value once a later attempt succeeds", async () => {
    let attempts = 0;
    const value = await retryDoOverload(async () => {
      attempts++;
      if (attempts < 3) throw new Error(OVERLOAD);
      return "ok";
    }, [1, 1, 1]);
    assert.equal(value, "ok");
    assert.equal(attempts, 3);
  });

  it("does not retry a different error and rejects after exactly one attempt", async () => {
    let attempts = 0;
    await assert.rejects(
      retryDoOverload(async () => {
        attempts++;
        throw new Error("boom");
      }, [1, 1, 1]),
      /boom/,
    );
    assert.equal(attempts, 1);
  });

  it("gives up after the delay list and rethrows the last error", async () => {
    let attempts = 0;
    const delays = [1, 1];
    await assert.rejects(
      retryDoOverload(async () => {
        attempts++;
        throw new Error(`${OVERLOAD} attempt ${attempts}`);
      }, delays),
      /attempt 3/,
    );
    assert.equal(attempts, delays.length + 1);
  });

  it("directory(c) proxies stub methods through the retry and passes properties through", async () => {
    let calls = 0;
    const fakeStub = {
      name: "directory",
      async flaky() {
        calls++;
        if (calls === 1) throw new Error(OVERLOAD);
        return `${this.name}:ok`;
      },
      async boom() {
        throw new Error("boom");
      },
    };
    const c = { env: { DIRECTORY: { getByName: () => fakeStub }, DO_OVERLOAD_RETRY_MS: "1,1" } };
    const stub = directory(c as never) as unknown as { name: string; flaky(): Promise<string>; boom(): Promise<unknown> };
    assert.equal(stub.name, "directory");
    assert.equal(await stub.flaky(), "directory:ok");
    assert.equal(calls, 2);
    await assert.rejects(stub.boom(), /boom/);
    assert.equal(directory(c as never), stub);
  });
});
