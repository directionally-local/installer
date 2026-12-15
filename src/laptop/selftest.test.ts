import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DL_DEFAULT_MODEL, type DlKey } from "./dl-key.js";
import { reportSelfTest, runSelfTest, SELF_TEST_REPORT_TIMEOUT_MS } from "./selftest.js";

const KEY: Pick<DlKey, "key" | "baseUrl"> = { key: "dl_sk_0123456789abcdef", baseUrl: "https://api.dl.new" };
const MODEL = "test/model-1";

type Route = (init: RequestInit) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A fake service: canned responses per path, every call recorded. */
function server(routes: Record<string, Route>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const route = routes[new URL(url).pathname];
    if (!route) throw new Error(`unexpected request ${url}`);
    return route(init);
  };
  return { calls, fetch, paths: () => calls.map((call) => new URL(call.url).pathname) };
}

/** A service where every check passes; overrides replace one path. */
function healthy(overrides: Record<string, Route> = {}) {
  return server({
    "/v1/me": () => json({ plan: "starter" }),
    "/v1/models": () => json({ data: [{ id: MODEL }] }),
    "/v1/chat/completions": () => json({ choices: [{ message: { content: "ok" } }] }),
    "/v1/selftest": () => new Response(null, { status: 202 }),
    ...overrides,
  });
}

function capture() {
  const chunks: string[] = [];
  return { chunks, out: (text: string) => void chunks.push(text), text: () => chunks.join("") };
}

function bodyOf(init: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

describe("runSelfTest", () => {
  it("passes all four checks, prints them, and reports a pass", async () => {
    const r = healthy();
    const o = capture();
    const result = await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out });

    assert.deepEqual(result, { ok: true });
    const text = o.text();
    assert.match(text, /✓ key accepted/);
    assert.match(text, new RegExp(`✓ model reachable \\(${MODEL}\\)`));
    assert.match(text, /✓ one token generated/);
    assert.match(text, /✓ a file written and read back/);
    assert.match(text, /your key works — you're ready/);
    assert.ok(!text.includes(KEY.key), "the key is never printed");

    const chat = r.calls.find((call) => call.url.endsWith("/v1/chat/completions"));
    assert.ok(chat);
    assert.equal(chat.init.method, "POST");
    assert.equal((chat.init.headers as Record<string, string>).authorization, `Bearer ${KEY.key}`);
    assert.deepEqual(bodyOf(chat.init), { model: MODEL, messages: [{ role: "user", content: "Say ok" }], max_tokens: 1 });

    const reports = r.calls.filter((call) => call.url.endsWith("/v1/selftest"));
    assert.equal(reports.length, 1);
    assert.deepEqual(bodyOf(reports[0]!.init), { result: "pass" });
  });

  it("prefers dl's default model when the list has it", async () => {
    const r = healthy({ "/v1/models": () => json({ data: [{ id: "other/model" }, { id: DL_DEFAULT_MODEL }] }) });
    const o = capture();
    assert.deepEqual(await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out }), { ok: true });
    const chat = r.calls.find((call) => call.url.endsWith("/v1/chat/completions"));
    assert.equal(bodyOf(chat!.init).model, DL_DEFAULT_MODEL);
    assert.match(o.text(), new RegExp(`model reachable \\(${DL_DEFAULT_MODEL}\\)`));
  });

  it("stops at the key when it's refused, and says to sign in again", async () => {
    const r = healthy({ "/v1/me": () => json({ error: "unauthorized" }, 401) });
    const o = capture();
    const result = await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out });

    assert.deepEqual(result, { ok: false, step: "key", status: 401, reason: "refused" });
    assert.ok(!r.paths().includes("/v1/models"), "no further steps run");
    assert.match(o.text(), /key not accepted \(HTTP 401\)/);
    assert.match(o.text(), /dl login/);
    const reports = r.calls.filter((call) => call.url.endsWith("/v1/selftest"));
    assert.equal(reports.length, 1);
    assert.deepEqual(bodyOf(reports[0]!.init), { result: "fail", step: "key", status: 401, reason: "refused" });
  });

  it("stops at the model when the list is empty", async () => {
    const r = healthy({ "/v1/models": () => json({ data: [] }) });
    const o = capture();
    assert.deepEqual(await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out }), { ok: false, step: "model" });
    assert.ok(!r.paths().includes("/v1/chat/completions"));
    assert.match(o.text(), /didn't list a model/);
  });

  it("stops at the token when the service fails, and says it's on our side", async () => {
    const r = healthy({ "/v1/chat/completions": () => json({ error: { code: "internal", message: "Something broke." } }, 500) });
    const o = capture();
    assert.deepEqual(await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out }), { ok: false, step: "token", status: 500, reason: "server" });
    const text = o.text();
    assert.match(text, /one token generated \(HTTP 500 · internal\)/);
    assert.match(text, /Something broke\./);
    assert.match(text, /on our side/);
    assert.match(text, /contact@directionallylocal\.com/);
  });

  it("keeps the connection advice when the answer has no token", async () => {
    const r = healthy({ "/v1/chat/completions": () => json({ choices: [] }) });
    const o = capture();
    assert.deepEqual(await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out }), { ok: false, step: "token", reason: "other" });
    assert.match(o.text(), /didn't answer/);
  });

  it("shows a 402's message, when the allowance resets and where to go", async () => {
    const r = healthy({
      "/v1/chat/completions": () =>
        json({ error: { code: "free_plan_limit", message: "You've used all your Free tokens this week.", resetsAt: "2026-11-16T00:00:00.000Z", plansUrl: "https://dl.new" } }, 402),
    });
    const o = capture();
    const result = await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out });
    assert.deepEqual(result, { ok: false, step: "token", status: 402, reason: "cap" });
    const text = o.text();
    assert.match(text, /one token generated \(HTTP 402 · free_plan_limit\)/);
    assert.match(text, /You've used all your Free tokens this week\./);
    assert.match(text, /It resets Mon, Nov 16, 2026, 00:00 UTC\./);
    assert.match(text, /Pick a plan at https:\/\/dl\.new\./);
    const reports = r.calls.filter((call) => call.url.endsWith("/v1/selftest"));
    assert.deepEqual(bodyOf(reports[0]!.init), { result: "fail", step: "token", status: 402, reason: "cap" });
  });

  it("shows a 429 as busy, with the Retry-After seconds", async () => {
    const r = healthy({
      "/v1/chat/completions": () =>
        new Response(JSON.stringify({ error: { code: "rate_limited", message: "Too many requests. Try again in 30 seconds." } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "30" },
        }),
    });
    const o = capture();
    const result = await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out });
    assert.deepEqual(result, { ok: false, step: "token", status: 429, reason: "rate" });
    const text = o.text();
    assert.match(text, /one token generated \(HTTP 429 · rate_limited\)/);
    assert.match(text, /busy right now/);
    assert.match(text, /Try again in 30 seconds/);
    assert.match(text, /Run dl again/);
  });

  it("keeps the connection advice when the request throws, and reports a network failure", async () => {
    const r = healthy({ "/v1/chat/completions": () => { throw new Error("offline"); } });
    const o = capture();
    const result = await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out });
    assert.deepEqual(result, { ok: false, step: "token", reason: "network" });
    const text = o.text();
    assert.match(text, /one token generated\n/);
    assert.ok(!text.includes("(HTTP"), "a thrown request has no status to show");
    assert.match(text, /Check your connection/);
    const reports = r.calls.filter((call) => call.url.endsWith("/v1/selftest"));
    assert.deepEqual(bodyOf(reports[0]!.init), { result: "fail", step: "token", reason: "network" });
  });

  it("stops at the file when the temp directory is missing", async () => {
    const r = healthy();
    const o = capture();
    const tmp = join(tmpdir(), `dl-selftest-missing-${process.pid}`);
    assert.deepEqual(await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out, tmp }), { ok: false, step: "file" });
    assert.match(o.text(), /Couldn't write a file in/);
  });

  it("sends no report with DL_NO_TELEMETRY, and still passes", async () => {
    const r = healthy();
    const o = capture();
    assert.deepEqual(await runSelfTest(KEY, { env: { DL_NO_TELEMETRY: "1" }, fetch: r.fetch, out: o.out }), { ok: true });
    assert.ok(!r.paths().includes("/v1/selftest"));
  });

  it("still passes when the report itself fails", async () => {
    const r = healthy({ "/v1/selftest": () => { throw new Error("offline"); } });
    const o = capture();
    assert.deepEqual(await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out }), { ok: true });
  });

  it("stops at the key when dl.new can't be reached", async () => {
    const r = healthy({ "/v1/me": () => { throw new Error("offline"); } });
    const o = capture();
    assert.deepEqual(await runSelfTest(KEY, { env: {}, fetch: r.fetch, out: o.out }), { ok: false, step: "key" });
    assert.match(o.text(), /connection/);
  });
});

describe("reportSelfTest", () => {
  it("posts the result with the key and a short timeout; 202 is true", async () => {
    const r = healthy();
    assert.equal(await reportSelfTest({ ok: true }, KEY, { env: {}, fetch: r.fetch }), true);
    assert.equal(r.calls.length, 1);
    const { url, init } = r.calls[0]!;
    assert.equal(url, "https://api.dl.new/v1/selftest");
    assert.equal(init.method, "POST");
    assert.equal((init.headers as Record<string, string>).authorization, `Bearer ${KEY.key}`);
    assert.deepEqual(bodyOf(init), { result: "pass" });
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(SELF_TEST_REPORT_TIMEOUT_MS, 4_000);
  });

  it("is false for another status, an error, or telemetry off", async () => {
    assert.equal(await reportSelfTest({ ok: true }, KEY, { env: {}, fetch: healthy({ "/v1/selftest": () => json({}, 200) }).fetch }), false);
    assert.equal(await reportSelfTest({ ok: true }, KEY, { env: {}, fetch: async () => { throw new Error("offline"); } }), false);
    const off = healthy();
    assert.equal(await reportSelfTest({ ok: true }, KEY, { env: { DO_NOT_TRACK: "1" }, fetch: off.fetch }), false);
    assert.equal(off.calls.length, 0);
  });
});
