import { registerHooks } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import {
  ALERT_INTERVAL_MS,
  HISTORY_TTL_SECONDS,
  MAX_AGE_MS,
  MAX_BYTES,
  handleFetch,
  runScheduled,
  type Env,
} from "../src/index.js";

/** `cloudflare:email`'s EmailMessage, keeping what it was given so a fake binding can read it. */
const EMAIL_STUB = `data:text/javascript,${encodeURIComponent(`
export class EmailMessage { constructor(from, to, raw) { this.from = from; this.to = to; this.raw = raw; } }
`)}`;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:email") return { url: EMAIL_STUB, format: "module", shortCircuit: true };
    return next(specifier, context);
  },
});

interface StoredEntry {
  value: string;
  metadata: Record<string, unknown> | null;
  expirationTtl?: number;
}

class FakeKV {
  readonly entries = new Map<string, StoredEntry>();
  failGet = false;

  async getWithMetadata(key: string): Promise<{ value: string | null; metadata?: Record<string, unknown> | null }> {
    if (this.failGet) throw new Error("kv get failed");
    const entry = this.entries.get(key);
    if (!entry) return { value: null, metadata: null };
    return { value: entry.value, metadata: entry.metadata };
  }

  async put(key: string, value: string, options?: { expirationTtl?: number; metadata?: Record<string, unknown> }): Promise<void> {
    this.entries.set(key, { value, metadata: options?.metadata ?? null, expirationTtl: options?.expirationTtl });
  }

  seed(key: string, value: string, metadata?: Record<string, unknown> | null): void {
    this.entries.set(key, { value, metadata: metadata ?? null });
  }
}

interface SentEmail {
  from: string;
  to: string;
  raw: string;
}

class FakeEmail {
  readonly sent: SentEmail[] = [];
  fail = false;

  async send(message: unknown): Promise<unknown> {
    if (this.fail) throw new Error("email send failed");
    const m = message as SentEmail;
    this.sent.push({ from: m.from, to: m.to, raw: m.raw });
    return {};
  }
}

function makeEnv(overrides: Partial<Env> = {}): { env: Env; kv: FakeKV; email: FakeEmail } {
  const kv = new FakeKV();
  const email = new FakeEmail();
  const env: Env = {
    STATS_KV: kv,
    STATS_READ_KEY: "read-secret",
    STATS_WRITE_KEY: "write-secret",
    ALERT_EMAIL: email,
    ALERT_EMAIL_TO: "owner@example.com",
    ...overrides,
  };
  return { env, kv, email };
}

const BASE = "https://api.dl.new";
const NOW = Date.parse("2026-12-17T12:00:00.000Z");

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function decodeBody(raw: string): string {
  const encoded = (raw.split("\r\n\r\n")[1] ?? "").replace(/\r\n/g, "");
  const binary = atob(encoded);
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

test("GET /stats.json requires the read key", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = "2026-12-17T11:00:00.000Z";
  const body = JSON.stringify({ generatedAt, usage: { generatedAt }, value: 1 });
  kv.seed("latest", body, { generatedAt });

  const missing = await handleFetch(new Request(`${BASE}/stats.json`), env, NOW);
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("www-authenticate"), "Bearer");
  assert.deepEqual(await missing.json(), { error: "unauthorized" });

  const wrong = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("nope") }), env, NOW);
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: "unauthorized" });

  const writeKey = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("write-secret") }), env, NOW);
  assert.equal(writeKey.status, 401);

  const ok = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), body);
  assert.equal(ok.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(ok.headers.get("x-generated-at"), generatedAt);
});

test("GET /stats.json stale boundary: 7h stale, 5h59m fresh, exactly 6h fresh", async () => {
  const cases = [
    { ageMs: 7 * 3600 * 1000, status: 503 },
    { ageMs: 5 * 3600 * 1000 + 59 * 60 * 1000, status: 200 },
    { ageMs: MAX_AGE_MS, status: 200 },
  ];
  for (const c of cases) {
    const { env, kv } = makeEnv();
    const generatedAt = new Date(NOW - c.ageMs).toISOString();
    const body = JSON.stringify({ generatedAt, usage: { generatedAt }, ok: true });
    kv.seed("latest", body, { generatedAt });
    const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
    assert.equal(res.status, c.status, `age ${c.ageMs}`);
    if (c.status === 503) {
      assert.equal(await res.text(), '{"error":"stale"}');
      assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("x-feed-stale"), "1");
      assert.equal(res.headers.get("x-generated-at"), generatedAt);
    } else {
      assert.equal(await res.text(), body);
      assert.equal(res.headers.get("x-generated-at"), generatedAt);
    }
  }
});

test("GET /stats.json with missing or invalid generatedAt is stale", async () => {
  const { env, kv } = makeEnv();
  kv.seed("latest", JSON.stringify({ ok: true }), null);
  const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res.status, 503);
  assert.equal(await res.text(), '{"error":"stale"}');
  assert.equal(res.headers.get("x-feed-stale"), "1");
  assert.equal(res.headers.get("x-generated-at"), null);

  kv.seed("latest", JSON.stringify({ generatedAt: "not-a-date" }), { generatedAt: "not-a-date" });
  const res2 = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res2.status, 503);
  assert.equal(await res2.text(), '{"error":"stale"}');
  assert.equal(res2.headers.get("x-feed-stale"), "1");
  assert.equal(res2.headers.get("x-generated-at"), "not-a-date");

  // Falls back to the JSON body's generatedAt when metadata has none.
  const generatedAt = "2026-12-17T11:00:00.000Z";
  const body = JSON.stringify({ generatedAt, usage: { generatedAt } });
  kv.seed("latest", body, null);
  const res3 = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res3.status, 200);
  assert.equal(await res3.text(), body);
  assert.equal(res3.headers.get("x-generated-at"), generatedAt);
});

test("GET /stats.json with no stored feed returns 503 no-feed", async () => {
  const { env } = makeEnv();
  const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res.status, 503);
  assert.equal(await res.text(), '{"error":"no-feed"}');
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("PUT /stats.json stores latest and hourly history with 30-day TTL", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = "2026-12-17T07:15:00.000Z";
  const body = JSON.stringify({ generatedAt, models: [] });
  const res = await handleFetch(
    new Request(`${BASE}/stats.json`, { method: "PUT", headers: auth("write-secret"), body }),
    env,
    NOW,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    key: "latest:2026-12-17T07",
    generatedAt,
    bytes: new TextEncoder().encode(body).length,
  });
  const latest = kv.entries.get("latest");
  assert.ok(latest);
  assert.equal(latest.value, body);
  assert.deepEqual(latest.metadata, { generatedAt });
  assert.equal(latest.expirationTtl, undefined);
  const history = kv.entries.get("latest:2026-12-17T07");
  assert.ok(history);
  assert.equal(history.value, body);
  assert.deepEqual(history.metadata, { generatedAt });
  assert.equal(history.expirationTtl, 2592000);
  assert.equal(HISTORY_TTL_SECONDS, 2592000);
});

test("PUT /stats.json rejects invalid feeds", async () => {
  const { env, kv } = makeEnv();
  const bad = [
    "not json",
    "[]",
    "null",
    JSON.stringify({ ok: true }),
    JSON.stringify({ generatedAt: 123 }),
    JSON.stringify({ generatedAt: "not-a-date" }),
  ];
  for (const body of bad) {
    const res = await handleFetch(
      new Request(`${BASE}/stats.json`, { method: "PUT", headers: auth("write-secret"), body }),
      env,
      NOW,
    );
    assert.equal(res.status, 400, body);
    assert.deepEqual(await res.json(), { error: "invalid-feed" });
  }
  assert.equal(kv.entries.size, 0);
});

test("PUT /stats.json rejects bodies over 2MB and stores nothing", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = "2026-12-17T07:15:00.000Z";
  const big = JSON.stringify({ generatedAt, blob: "x".repeat(MAX_BYTES) });
  assert.ok(new TextEncoder().encode(big).length > MAX_BYTES);
  const res = await handleFetch(
    new Request(`${BASE}/stats.json`, { method: "PUT", headers: auth("write-secret"), body: big }),
    env,
    NOW,
  );
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: "too-large" });
  assert.equal(kv.entries.size, 0);

  const res2 = await handleFetch(
    new Request(`${BASE}/stats.json`, {
      method: "PUT",
      headers: { ...auth("write-secret"), "content-length": String(MAX_BYTES + 1) },
      body: JSON.stringify({ generatedAt }),
    }),
    env,
    NOW,
  );
  assert.equal(res2.status, 413);
  assert.equal(kv.entries.size, 0);
});

test("PUT /stats.json rejects the read key", async () => {
  const { env, kv } = makeEnv();
  const body = JSON.stringify({ generatedAt: "2026-12-17T07:15:00.000Z" });
  const res = await handleFetch(
    new Request(`${BASE}/stats.json`, { method: "PUT", headers: auth("read-secret"), body }),
    env,
    NOW,
  );
  assert.equal(res.status, 401);
  assert.equal(kv.entries.size, 0);
});

test("PUT then GET /stats.json returns byte-for-byte the same JSON text", async () => {
  const { env } = makeEnv();
  const generatedAt = "2026-12-17T07:15:00.000Z";
  const body = `{\n  "generatedAt": "${generatedAt}",\n  "usage": { "generatedAt": "${generatedAt}" },\n  "note": "spacing preserved"\n}`;
  const put = await handleFetch(
    new Request(`${BASE}/stats.json`, { method: "PUT", headers: auth("write-secret"), body }),
    env,
    NOW,
  );
  assert.equal(put.status, 200);
  const get = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(get.status, 200);
  assert.equal(await get.text(), body);
});

test("PUT/GET /stats.md and /stats/users.csv round trip and validation", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = "2026-12-17T07:15:00.000Z";
  const md = "# Stats\n\nhello\n";
  const putMd = await handleFetch(
    new Request(`${BASE}/stats.md`, {
      method: "PUT",
      headers: { ...auth("write-secret"), "x-generated-at": generatedAt },
      body: md,
    }),
    env,
    NOW,
  );
  assert.equal(putMd.status, 200);
  assert.deepEqual(await putMd.json(), {
    ok: true,
    key: "latest-md:2026-12-17T07",
    generatedAt,
    bytes: new TextEncoder().encode(md).length,
  });
  assert.equal(kv.entries.get("latest-md")?.expirationTtl, undefined);
  assert.equal(kv.entries.get("latest-md:2026-12-17T07")?.expirationTtl, 2592000);
  const getMd = await handleFetch(new Request(`${BASE}/stats.md`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(getMd.status, 200);
  assert.equal(await getMd.text(), md);
  assert.equal(getMd.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(getMd.headers.get("cache-control"), "no-store");
  assert.equal(getMd.headers.get("x-generated-at"), generatedAt);

  const csv = "model,requests\nfoo,1\n";
  const putCsv = await handleFetch(
    new Request(`${BASE}/stats/users.csv`, {
      method: "PUT",
      headers: { ...auth("write-secret"), "x-generated-at": generatedAt },
      body: csv,
    }),
    env,
    NOW,
  );
  assert.equal(putCsv.status, 200);
  assert.deepEqual(await putCsv.json(), {
    ok: true,
    key: "latest-users-csv:2026-12-17T07",
    generatedAt,
    bytes: new TextEncoder().encode(csv).length,
  });
  const getCsv = await handleFetch(new Request(`${BASE}/stats/users.csv`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(getCsv.status, 200);
  assert.equal(await getCsv.text(), csv);
  assert.equal(getCsv.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(getCsv.headers.get("x-generated-at"), generatedAt);

  const missing = await handleFetch(
    new Request(`${BASE}/stats.md`, { method: "PUT", headers: auth("write-secret"), body: md }),
    env,
    NOW,
  );
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: "missing-generated-at" });

  const invalid = await handleFetch(
    new Request(`${BASE}/stats/users.csv`, {
      method: "PUT",
      headers: { ...auth("write-secret"), "x-generated-at": "nope" },
      body: csv,
    }),
    env,
    NOW,
  );
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "missing-generated-at" });

  const oldGeneratedAt = new Date(NOW - 7 * 3600 * 1000).toISOString();
  kv.seed("latest-users-csv", csv, { generatedAt: oldGeneratedAt });
  const stale = await handleFetch(new Request(`${BASE}/stats/users.csv`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(stale.status, 503);
  assert.equal(await stale.text(), '{"error":"stale"}');
  assert.equal(stale.headers.get("x-feed-stale"), "1");
  assert.equal(stale.headers.get("x-generated-at"), oldGeneratedAt);
});

test("POST /stats/alert sends one email and rate limits for an hour", async () => {
  const { env, kv, email } = makeEnv();
  const res = await handleFetch(
    new Request(`${BASE}/stats/alert`, {
      method: "POST",
      headers: auth("write-secret"),
      body: JSON.stringify({ message: "hello world" }),
    }),
    env,
    NOW,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, sent: true });
  assert.equal(email.sent.length, 1);
  const sent = email.sent[0]!;
  assert.equal(sent.from, "alerts@dl.new");
  assert.equal(sent.to, "owner@example.com");
  assert.match(sent.raw, /^From: dl stats feed <alerts@dl\.new>\r\n/);
  assert.match(sent.raw, /\r\nTo: <owner@example\.com>\r\n/);
  assert.match(sent.raw, /\r\nSubject: stats feed: hello world\r\n/);
  assert.match(sent.raw, /\r\nMIME-Version: 1\.0\r\n/);
  assert.match(sent.raw, /\r\nContent-Type: text\/plain; charset=utf-8\r\n/);
  assert.match(sent.raw, /\r\nContent-Transfer-Encoding: base64\r\n/);
  const decoded = decodeBody(sent.raw);
  assert.ok(decoded.includes("stats feed: hello world"));
  assert.ok(decoded.includes("Sent by the stats feed Worker (ENG-406)."));
  assert.equal(kv.entries.get("alert:last")?.value, String(NOW));
  assert.equal(kv.entries.get("alert:last")?.expirationTtl, 7200);

  const second = await handleFetch(
    new Request(`${BASE}/stats/alert`, { method: "POST", headers: auth("write-secret"), body: "plain text" }),
    env,
    NOW + 30 * 60 * 1000,
  );
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { ok: true, sent: false });
  assert.equal(email.sent.length, 1);

  const third = await handleFetch(
    new Request(`${BASE}/stats/alert`, { method: "POST", headers: auth("write-secret"), body: "again" }),
    env,
    NOW + ALERT_INTERVAL_MS + 1,
  );
  assert.equal(third.status, 200);
  assert.deepEqual(await third.json(), { ok: true, sent: true });
  assert.equal(email.sent.length, 2);
  assert.equal(kv.entries.get("alert:last")?.value, String(NOW + ALERT_INTERVAL_MS + 1));
});

test("POST /stats/alert normalizes and validates the message", async () => {
  const { env, email } = makeEnv();
  const res = await handleFetch(
    new Request(`${BASE}/stats/alert`, {
      method: "POST",
      headers: auth("write-secret"),
      body: "  line one\r\nline two  ",
    }),
    env,
    NOW,
  );
  assert.equal(res.status, 200);
  assert.equal(email.sent.length, 1);
  assert.match(email.sent[0]!.raw, /\r\nSubject: stats feed: line one line two\r\n/);

  const empty = await handleFetch(
    new Request(`${BASE}/stats/alert`, { method: "POST", headers: auth("write-secret"), body: "   \n  " }),
    env,
    NOW + 2 * ALERT_INTERVAL_MS,
  );
  assert.equal(empty.status, 400);
  assert.deepEqual(await empty.json(), { error: "invalid-message" });

  const long = "a".repeat(400);
  const resLong = await handleFetch(
    new Request(`${BASE}/stats/alert`, {
      method: "POST",
      headers: auth("write-secret"),
      body: JSON.stringify({ message: long }),
    }),
    env,
    NOW + 3 * ALERT_INTERVAL_MS,
  );
  assert.equal(resLong.status, 200);
  assert.equal(email.sent.length, 2);
  const subjectLine = email.sent[1]!.raw.split("\r\n").find((line) => line.startsWith("Subject: ")) ?? "";
  assert.equal(subjectLine.length, "Subject: ".length + 150);
  assert.ok(subjectLine.startsWith("Subject: stats feed: aaa"));
  const decoded = decodeBody(email.sent[1]!.raw);
  assert.ok(decoded.includes("stats feed: " + "a".repeat(300)));
  assert.ok(!decoded.includes("a".repeat(301)));
});

test("POST /stats/alert requires the write key", async () => {
  const { env, email } = makeEnv();
  const missing = await handleFetch(
    new Request(`${BASE}/stats/alert`, { method: "POST", body: "hello" }),
    env,
    NOW,
  );
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("www-authenticate"), "Bearer");
  assert.deepEqual(await missing.json(), { error: "unauthorized" });

  const readKey = await handleFetch(
    new Request(`${BASE}/stats/alert`, { method: "POST", headers: auth("read-secret"), body: "hello" }),
    env,
    NOW,
  );
  assert.equal(readKey.status, 401);
  assert.equal(email.sent.length, 0);
});

test("POST /stats/alert failure does not set alert:last and returns sent:false", async () => {
  const { env, kv, email } = makeEnv();
  email.fail = true;
  const res = await handleFetch(
    new Request(`${BASE}/stats/alert`, { method: "POST", headers: auth("write-secret"), body: "hello" }),
    env,
    NOW,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, sent: false });
  assert.equal(kv.entries.has("alert:last"), false);

  const noBinding = makeEnv({ ALERT_EMAIL: undefined });
  const res2 = await handleFetch(
    new Request(`${BASE}/stats/alert`, { method: "POST", headers: auth("write-secret"), body: "hello" }),
    noBinding.env,
    NOW,
  );
  assert.equal(res2.status, 200);
  assert.deepEqual(await res2.json(), { ok: true, sent: false });
  assert.equal(noBinding.kv.entries.has("alert:last"), false);
});

test("scheduled: fresh feed sends nothing, stale/missing/invalid sends one email", async () => {
  const fresh = makeEnv();
  const generatedAt = "2026-12-17T11:00:00.000Z";
  fresh.kv.seed("latest", JSON.stringify({ generatedAt, usage: { generatedAt } }), { generatedAt });
  assert.equal(await runScheduled(fresh.env, NOW), false);
  assert.equal(fresh.email.sent.length, 0);

  const stale = makeEnv();
  const oldGeneratedAt = new Date(NOW - 7 * 3600 * 1000).toISOString();
  stale.kv.seed("latest", JSON.stringify({ generatedAt: oldGeneratedAt }), { generatedAt: oldGeneratedAt });
  assert.equal(await runScheduled(stale.env, NOW), true);
  assert.equal(stale.email.sent.length, 1);
  assert.equal(stale.email.sent[0]!.to, "owner@example.com");
  assert.equal(stale.email.sent[0]!.from, "alerts@dl.new");
  const expected = `stats feed stale: generatedAt ${oldGeneratedAt} (7.0h old)`;
  assert.match(stale.email.sent[0]!.raw, new RegExp(`\\r\\nSubject: ${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\r\\n`));
  assert.ok(decodeBody(stale.email.sent[0]!.raw).includes(expected));
  assert.equal(await runScheduled(stale.env, NOW + 30 * 60 * 1000), false);
  assert.equal(stale.email.sent.length, 1);

  const missing = makeEnv();
  assert.equal(await runScheduled(missing.env, NOW), true);
  assert.equal(missing.email.sent.length, 1);
  assert.ok(decodeBody(missing.email.sent[0]!.raw).includes("stats feed has no snapshot"));

  const invalid = makeEnv();
  invalid.kv.seed("latest", JSON.stringify({ generatedAt: "not-a-date" }), { generatedAt: "not-a-date" });
  assert.equal(await runScheduled(invalid.env, NOW), true);
  assert.equal(invalid.email.sent.length, 1);
  assert.ok(decodeBody(invalid.email.sent[0]!.raw).includes("stats feed has no valid generatedAt"));

  const broken = makeEnv();
  broken.kv.failGet = true;
  assert.equal(await runScheduled(broken.env, NOW), false);
  assert.equal(broken.email.sent.length, 0);
});

test("unconfigured secrets fail closed with 503 not-configured", async () => {
  const noRead = makeEnv({ STATS_READ_KEY: undefined });
  noRead.kv.seed("latest", JSON.stringify({ generatedAt: "2026-12-17T11:00:00.000Z" }), {
    generatedAt: "2026-12-17T11:00:00.000Z",
  });
  const get = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("anything") }), noRead.env, NOW);
  assert.equal(get.status, 503);
  assert.deepEqual(await get.json(), { error: "not-configured" });

  const noWrite = makeEnv({ STATS_WRITE_KEY: undefined });
  const put = await handleFetch(
    new Request(`${BASE}/stats.json`, {
      method: "PUT",
      headers: auth("anything"),
      body: JSON.stringify({ generatedAt: "2026-12-17T11:00:00.000Z" }),
    }),
    noWrite.env,
    NOW,
  );
  assert.equal(put.status, 503);
  assert.deepEqual(await put.json(), { error: "not-configured" });

  const alert = await handleFetch(
    new Request(`${BASE}/stats/alert`, { method: "POST", headers: auth("anything"), body: "hello" }),
    noWrite.env,
    NOW,
  );
  assert.equal(alert.status, 503);
  assert.deepEqual(await alert.json(), { error: "not-configured" });
});

test("unknown path is 404 and other methods are 405 with Allow", async () => {
  const { env } = makeEnv();
  const notFound = await handleFetch(new Request(`${BASE}/stats/nope`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), { error: "not-found" });

  const method = await handleFetch(
    new Request(`${BASE}/stats.json`, { method: "DELETE", headers: auth("write-secret") }),
    env,
    NOW,
  );
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "GET, PUT");
  assert.deepEqual(await method.json(), { error: "method-not-allowed" });

  const alertMethod = await handleFetch(new Request(`${BASE}/stats/alert`, { method: "GET" }), env, NOW);
  assert.equal(alertMethod.status, 405);
  assert.equal(alertMethod.headers.get("allow"), "POST");
});

test("GET /stats.json is 200 with x-feed-partial when reportsOffSkipped is non-empty and usage is fresh (ENG-1131)", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = new Date(NOW - 60 * 1000).toISOString();
  const body = JSON.stringify({ generatedAt, usage: { generatedAt }, reportsOffSkipped: ["feed_check", "try_keys"] });
  kv.seed("latest", body, { generatedAt });
  const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), body);
  assert.equal(res.headers.get("x-feed-stale"), null);
  assert.equal(res.headers.get("x-feed-partial"), "feed_check,try_keys");
  assert.equal(res.headers.get("x-generated-at"), generatedAt);
  // the human summary and CSV are not JSON snapshots: unchanged contract
  const md = "hello";
  kv.seed("latest-md", md, { generatedAt });
  const mdRes = await handleFetch(new Request(`${BASE}/stats.md`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(mdRes.status, 200);
});

test("GET /stats.json is 200 with x-feed-partial when the run recorded routine source errors (ENG-1131)", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = new Date(NOW - 60 * 1000).toISOString();
  kv.seed("latest", JSON.stringify({ generatedAt, usage: { generatedAt }, errors: { people: "TimeoutError: The read operation timed out", plan_week: "TimeoutError: The read operation timed out" } }), { generatedAt });
  const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-feed-partial"), "people,plan_week");
});

test("GET /stats.json is 200 with x-feed-partial when a non-usage section carries its own generatedAt older than 6h (ENG-1131)", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = new Date(NOW - 60 * 1000).toISOString();
  const oldSection = new Date(NOW - 8 * 3600 * 1000).toISOString();
  const body = JSON.stringify({ generatedAt, usage: { generatedAt, requests: 1 }, siteFunnel: { generatedAt: oldSection } });
  kv.seed("latest", body, { generatedAt });
  const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-feed-partial"), "siteFunnel");
  assert.equal(res.headers.get("x-feed-stale"), null);
  // a fresh section stamp is fine and clears the partial header
  const ok = JSON.parse(body) as Record<string, unknown>;
  ok.siteFunnel = { generatedAt };
  kv.seed("latest", JSON.stringify(ok), { generatedAt });
  const okRes = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("x-feed-partial"), null);
});

test("GET /stats.json with reportsOffSkipped empty and no errors is still 200", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = new Date(NOW - 60 * 1000).toISOString();
  kv.seed("latest", JSON.stringify({ generatedAt, usage: { generatedAt, requests: 1 }, reportsOffSkipped: [] }), { generatedAt });
  const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res.status, 200);
});

test("scheduled: a fresh but partial snapshot with fresh usage does not alert; a null usage does (ENG-1131)", async () => {
  // the good 01:11Z snapshot shape: routine errors + reportsOffSkipped, but usage is fresh
  const good = makeEnv();
  const generatedAt = new Date(NOW - 60 * 1000).toISOString();
  good.kv.seed(
    "latest",
    JSON.stringify({ generatedAt, usage: { generatedAt }, errors: { people: "TimeoutError", plan_week: "TimeoutError" }, reportsOffSkipped: ["feed_check", "try_keys"] }),
    { generatedAt },
  );
  assert.equal(await runScheduled(good.env, NOW), false);
  assert.equal(good.email.sent.length, 0);
  // usage null (cheap-only run): alert
  const partial = makeEnv();
  partial.kv.seed("latest", JSON.stringify({ generatedAt, usage: null, reportsOffSkipped: ["usage"] }), { generatedAt });
  assert.equal(await runScheduled(partial.env, NOW), true);
  assert.equal(partial.email.sent.length, 1);
  assert.ok(decodeBody(partial.email.sent[0]!.raw).includes("stats feed not servable (503): usage-stale"));
});

test("GET /stats.json is 200 when top-level generatedAt is 1 min old and usage is 2 min old (ENG-1131)", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = new Date(NOW - 60 * 1000).toISOString();
  const usageGeneratedAt = new Date(NOW - 2 * 60 * 1000).toISOString();
  const body = JSON.stringify({ generatedAt, usage: { generatedAt: usageGeneratedAt, requests: 1 } });
  kv.seed("latest", body, { generatedAt });
  const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), body);
  assert.equal(res.headers.get("x-generated-at"), generatedAt);
  assert.equal(res.headers.get("x-feed-stale"), null);
});

test("GET /stats.json is 503 usage-stale when top-level generatedAt is 70 s old but usage is 7 h old (ENG-1131)", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = new Date(NOW - 70 * 1000).toISOString();
  const usageGeneratedAt = new Date(NOW - 7 * 3600 * 1000).toISOString();
  const body = JSON.stringify({ generatedAt, usage: { generatedAt: usageGeneratedAt, requests: 1 } });
  kv.seed("latest", body, { generatedAt });
  const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "stale", reason: "usage-stale" });
  assert.equal(res.headers.get("x-feed-stale"), "1");
  assert.equal(res.headers.get("x-feed-stale-reason"), "usage-stale");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-generated-at"), generatedAt);
});

test("GET /stats.json is 503 usage-stale when usage is null (ENG-1131)", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = new Date(NOW - 60 * 1000).toISOString();
  const body = JSON.stringify({ generatedAt, usage: null });
  kv.seed("latest", body, { generatedAt });
  const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "stale", reason: "usage-stale" });
  assert.equal(res.headers.get("x-feed-stale"), "1");
  assert.equal(res.headers.get("x-feed-stale-reason"), "usage-stale");
  assert.equal(res.headers.get("x-generated-at"), generatedAt);
});

test("GET /stats.json is 503 usage-stale when usage.generatedAt is malformed or missing (ENG-1131)", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = new Date(NOW - 60 * 1000).toISOString();
  for (const usage of [{ generatedAt: "not-a-date", requests: 1 }, { requests: 1 }, { generatedAt: 123 }, { generatedAt: generatedAt }]) {
    if (typeof usage.generatedAt === "string" && usage.generatedAt === generatedAt) continue;
    const body = JSON.stringify({ generatedAt, usage });
    kv.seed("latest", body, { generatedAt });
    const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
    assert.equal(res.status, 503, JSON.stringify(usage));
    assert.deepEqual(await res.json(), { error: "stale", reason: "usage-stale" });
    assert.equal(res.headers.get("x-feed-stale"), "1");
    assert.equal(res.headers.get("x-feed-stale-reason"), "usage-stale");
    assert.equal(res.headers.get("x-generated-at"), generatedAt);
  }
});

test("GET /stats.md and /stats/users.csv keep the age-only contract on the same stale usage snapshot (ENG-1131)", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = new Date(NOW - 60 * 1000).toISOString();
  const usageGeneratedAt = new Date(NOW - 71 * 60 * 1000).toISOString();
  const body = JSON.stringify({ generatedAt, usage: { generatedAt: usageGeneratedAt, requests: 1 } });
  kv.seed("latest-md", body, { generatedAt });
  kv.seed("latest-users-csv", body, { generatedAt });
  for (const path of ["/stats.md", "/stats/users.csv"]) {
    const res = await handleFetch(new Request(`${BASE}${path}`, { headers: auth("read-secret") }), env, NOW);
    assert.equal(res.status, 200, path);
    assert.equal(await res.text(), body);
    assert.equal(res.headers.get("x-generated-at"), generatedAt);
  }
});

test("scheduled: a fresh top-level generatedAt with a stale usage section alerts (ENG-1131)", async () => {
  const { env, kv, email } = makeEnv();
  const generatedAt = new Date(NOW - 70 * 1000).toISOString();
  const usageGeneratedAt = new Date(NOW - 7 * 3600 * 1000).toISOString();
  kv.seed("latest", JSON.stringify({ generatedAt, usage: { generatedAt: usageGeneratedAt } }), { generatedAt });
  assert.equal(await runScheduled(env, NOW), true);
  assert.equal(email.sent.length, 1);
  assert.ok(decodeBody(email.sent[0]!.raw).includes("stats feed not servable (503): usage-stale"));
});

test("GET /stats.json is 200 with x-feed-partial on the current 01:11Z snapshot shape: fresh usage + people/plan_week errors + reportsOffSkipped (ENG-1131)", async () => {
  const { env, kv } = makeEnv();
  const generatedAt = new Date(NOW - 70 * 1000).toISOString();
  const usageGeneratedAt = new Date(NOW - 62 * 1000).toISOString();
  const body = JSON.stringify({
    generatedAt,
    usage: { generatedAt: usageGeneratedAt, weeklyActive: [] },
    errors: { people: "TimeoutError: The read operation timed out", plan_week: "TimeoutError: The read operation timed out" },
    reportsOffSkipped: ["feed_check", "try_keys"],
    feedCheck: { ok: false, skipped: "paid-account check failed" },
  });
  kv.seed("latest", body, { generatedAt });
  const res = await handleFetch(new Request(`${BASE}/stats.json`, { headers: auth("read-secret") }), env, NOW);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), body);
  assert.equal(res.headers.get("x-feed-partial"), "feed_check,people,plan_week,try_keys");
  assert.equal(res.headers.get("x-feed-stale"), null);
  assert.equal(res.headers.get("x-generated-at"), generatedAt);
});
