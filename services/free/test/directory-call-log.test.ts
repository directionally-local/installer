import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
// app.js imports cloudflare:workers, which the harness maps once it has loaded.
import "./harness.js";

const { directory, directoryFor, resetDirectoryCallLogForTests } = await import("../src/app.js");

const MINUTE_A = Date.parse("2026-12-29T10:00:00.000Z");
const MINUTE_B = Date.parse("2026-12-29T10:01:00.000Z");
const MINUTE_C = Date.parse("2026-12-29T10:02:00.000Z");

function fakeCtx(now: number, method: string, pathname: string, stub: Record<string, unknown>) {
  return {
    now: () => now,
    request: { method },
    url: new URL(`https://api.dl.new${pathname}`),
    env: { DIRECTORY: { getByName: () => stub }, DO_OVERLOAD_RETRY_MS: "1,1" },
  };
}

function captureLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return {
    lines,
    restore: () => {
      console.log = original;
    },
  };
}

describe("ENG-1180 Directory call log", () => {
  beforeEach(() => {
    resetDirectoryCallLogForTests();
  });

  it("logs one line per minute grouped by route and method", async () => {
    const stub = { async gate() { return "ok"; } };
    const capture = captureLogs();
    try {
      await (directory(fakeCtx(MINUTE_A + 1000, "POST", "/v1/chat/completions", stub) as never) as unknown as { gate(): Promise<string> }).gate();
      await (directory(fakeCtx(MINUTE_A + 2000, "POST", "/v1/chat/completions", stub) as never) as unknown as { gate(): Promise<string> }).gate();
      await (directory(fakeCtx(MINUTE_A + 3000, "GET", "/v1/plans", stub) as never) as unknown as { gate(): Promise<string> }).gate();
      assert.deepEqual(capture.lines, []);

      await (directory(fakeCtx(MINUTE_B + 1000, "POST", "/v1/chat/completions", stub) as never) as unknown as { gate(): Promise<string> }).gate();
      assert.deepEqual(capture.lines, [
        "directory calls 2026-12-29T10:00Z total=3: POST /v1/chat/completions gate=2, GET /v1/plans gate=1",
      ]);

      await (directory(fakeCtx(MINUTE_C + 1000, "GET", "/v1/plans", stub) as never) as unknown as { gate(): Promise<string> }).gate();
      assert.deepEqual(capture.lines, [
        "directory calls 2026-12-29T10:00Z total=3: POST /v1/chat/completions gate=2, GET /v1/plans gate=1",
        "directory calls 2026-12-29T10:01Z total=1: POST /v1/chat/completions gate=1",
      ]);
    } finally {
      capture.restore();
    }
  });

  it("caps the line at 40 keys and appends other=<sum of omitted>", async () => {
    const stub = { async gate() { return "ok"; } };
    const capture = captureLogs();
    try {
      for (let i = 0; i < 45; i++) {
        // Letter-only segments: digits would normalise to :id and merge into one key.
        const suffix = String.fromCharCode(97 + Math.floor(i / 26)) + String.fromCharCode(97 + (i % 26));
        const ctx = fakeCtx(MINUTE_A + 1000, "GET", `/v1/route-${suffix}`, stub);
        await (directory(ctx as never) as unknown as { gate(): Promise<string> }).gate();
      }
      await (directory(fakeCtx(MINUTE_B + 1000, "GET", "/v1/plans", stub) as never) as unknown as { gate(): Promise<string> }).gate();
      assert.equal(capture.lines.length, 1);
      const line = capture.lines[0] ?? "";
      assert.match(line, /^directory calls 2026-12-29T10:00Z total=45: /);
      const body = line.slice(line.indexOf(": ") + 2);
      const parts = body.split(", ");
      assert.equal(parts.length, 41);
      assert.equal(parts.filter((part) => part.includes("=")).length, 41);
      assert.equal(parts[40], "other=5");
      assert.equal(parts.slice(0, 40).filter((part) => part.endsWith("=1")).length, 40);
    } finally {
      capture.restore();
    }
  });

  it("counts a throwing method and still rejects with the original error", async () => {
    const stub = { async boom() { throw new Error("boom"); } };
    const capture = captureLogs();
    try {
      const ctx = fakeCtx(MINUTE_A + 1000, "POST", "/v1/chat/completions", stub);
      await assert.rejects(
        (directory(ctx as never) as unknown as { boom(): Promise<unknown> }).boom(),
        /boom/,
      );
      await (directory(fakeCtx(MINUTE_B + 1000, "GET", "/v1/plans", stub) as never) as unknown as { boom(): Promise<unknown> }).boom().catch(() => {});
      assert.deepEqual(capture.lines, [
        "directory calls 2026-12-29T10:00Z total=1: POST /v1/chat/completions boom=1",
      ]);
    } finally {
      capture.restore();
    }
  });

  it("uses the (unknown) ? fallback for a bare ctx without request or url", async () => {
    const stub = { async gate() { return "ok"; } };
    const capture = captureLogs();
    try {
      const bare = { now: () => MINUTE_A + 1000, env: { DIRECTORY: { getByName: () => stub } } };
      await (directory(bare as never) as unknown as { gate(): Promise<string> }).gate();
      await (directory(fakeCtx(MINUTE_B + 1000, "GET", "/v1/plans", stub) as never) as unknown as { gate(): Promise<string> }).gate();
      assert.equal(capture.lines.length, 1);
      assert.match(capture.lines[0] ?? "", / total=1: \(unknown\) \?=1$/);
    } finally {
      capture.restore();
    }
  });

  it("counts one per invocation, not per retry attempt", async () => {
    const OVERLOAD = "Durable Object is overloaded. Requests queued for too long.";
    let attempts = 0;
    const stub = {
      async flaky() {
        attempts++;
        if (attempts === 1) throw new Error(OVERLOAD);
        return "ok";
      },
    };
    const capture = captureLogs();
    try {
      const ctx = fakeCtx(MINUTE_A + 1000, "POST", "/v1/chat/completions", stub);
      assert.equal(await (directory(ctx as never) as unknown as { flaky(): Promise<string> }).flaky(), "ok");
      assert.equal(attempts, 2);
      await (directory(fakeCtx(MINUTE_B + 1000, "GET", "/v1/plans", stub) as never) as unknown as { flaky(): Promise<string> }).flaky();
      assert.deepEqual(capture.lines, [
        "directory calls 2026-12-29T10:00Z total=1: POST /v1/chat/completions flaky=1",
      ]);
    } finally {
      capture.restore();
    }
  });
  it("directoryFor counts under its fixed route label and time source", async () => {
    const stub = { async gate() { return "ok"; } };
    const capture = captureLogs();
    try {
      await (directoryFor({ DIRECTORY: { getByName: () => stub } } as never, "cron:digest", () => MINUTE_A + 1000) as unknown as { gate(): Promise<string> }).gate();
      await (directory(fakeCtx(MINUTE_B + 1000, "GET", "/v1/plans", stub) as never) as unknown as { gate(): Promise<string> }).gate();
      assert.equal(capture.lines.length, 1);
      assert.match(capture.lines[0] ?? "", / total=1: cron:digest gate=1$/);
    } finally {
      capture.restore();
    }
  });

  it("directoryFor does not retry an overload error and counts the call once", async () => {
    const OVERLOAD = "Durable Object is overloaded. Requests queued for too long.";
    let attempts = 0;
    const failing = { async gate() { attempts++; throw new Error(OVERLOAD); } };
    const ok = { async gate() { return "ok"; } };
    const capture = captureLogs();
    try {
      const store = directoryFor({ DIRECTORY: { getByName: () => failing } } as never, "cron:probes", () => MINUTE_A + 1000) as unknown as { gate(): Promise<unknown> };
      await assert.rejects(store.gate(), /overloaded/);
      assert.equal(attempts, 1);
      await (directory(fakeCtx(MINUTE_B + 1000, "GET", "/v1/plans", ok) as never) as unknown as { gate(): Promise<string> }).gate();
      assert.equal(capture.lines.length, 1);
      assert.match(capture.lines[0] ?? "", / total=1: cron:probes gate=1$/);
    } finally {
      capture.restore();
    }
  });
  it("normalises ids and tokens in the path so the log never carries them", async () => {
    const stub = { async gate() { return "ok"; } };
    const capture = captureLogs();
    try {
      // [method, request path, the key it must log as]
      const cases: Array<[string, string, string]> = [
        ["POST", "/v1/claim/abc123token", "POST /v1/claim/:id"],
        ["POST", "/v1/cli-login/ab12cd34", "POST /v1/cli-login/:id"],
        ["GET", "/admin/people/100", "GET /admin/people/:id"],
        ["GET", "/v1/keys/dlk_100_abc", "GET /v1/keys/:id"],
        ["GET", "/v1/responses/resp_abc123", "GET /v1/responses/:id"],
        ["GET", "/v1/referrals/abc123", "GET /v1/referrals/:id"],
        ["GET", "/admin/synthetic-accounts/cleanup", "GET /admin/:id/cleanup"],
        ["GET", "/v1/plans", "GET /v1/plans"],
        ["POST", "/anthropic/v1/messages", "POST /anthropic/v1/messages"],
        ["POST", "/v1/chat/completions/", "POST /v1/chat/completions"],
      ];
      for (const [method, path] of cases) {
        await (directory(fakeCtx(MINUTE_A + 1000, method, path, stub) as never) as unknown as { gate(): Promise<string> }).gate();
      }
      await (directory(fakeCtx(MINUTE_B + 1000, "GET", "/v1/plans", stub) as never) as unknown as { gate(): Promise<string> }).gate();
      assert.equal(capture.lines.length, 1);
      const line = capture.lines[0] ?? "";
      assert.match(line, / total=10: /);
      for (const [, , expected] of cases) {
        assert.ok(line.includes(`${expected} gate=1`), `${expected} missing from ${line}`);
      }
      assert.ok(!line.includes("abc123token"), line);
      assert.ok(!line.includes("ab12cd34"), line);
      assert.ok(!line.includes("/admin/people/100"), line);
      assert.ok(!line.includes("dlk_100_abc"), line);
      assert.ok(!line.includes("synthetic-accounts"), line);
    } finally {
      capture.restore();
    }
  });
});
