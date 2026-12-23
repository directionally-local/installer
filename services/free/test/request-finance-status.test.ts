import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { ADMIN_ID, createInvite, createService, errorCode, MODEL, type Service } from "./harness.js";
import { PROBE_CRON } from "../src/probes.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-924: the read-only, admin-authenticated aggregate status of the ENG-902 request_finance
 * backfill, and the safe outcome (counts and timestamps only) recorded by each scheduled tick.
 */

function entry(service: Service): { state: { db: DatabaseSync; storage: { sql: never } } } {
  service.directory();
  return service.namespaces.DIRECTORY!.instances.get("directory") as never;
}
const db = (service: Service) => entry(service).state.db;
const count = (service: Service, table: string) => (db(service).prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

async function scheduled(service: Service, cron: string, at = service.clock.now): Promise<void> {
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron, scheduledTime: at }, service.env as never);
}

type RawRow = [number, number, number, number, number, number, number, string, string, number | null, string];

function insertRawRequests(service: Service, rows: RawRow[]): void {
  const insert = db(service).prepare(
    `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, completion_tokens, cached_tokens, charged_tokens, cost_usd, status, upstream, credit_usd, upstream_outcome)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const [githubId, isAdmin, at, prompt, completion, cached, charged, status, upstream, credit, outcome] of rows) {
    insert.run(githubId, isAdmin, at, MODEL, prompt, completion, cached, charged, 0.01, status, upstream, credit, outcome);
  }
}

type StatusBody = {
  cursor: number;
  done: boolean;
  rows: number;
  lastTick: { at: string; copied: number } | null;
  errorCount: number;
  lastErrorAt: string | null;
};

const STATUS_KEYS = ["cursor", "done", "errorCount", "lastErrorAt", "lastTick", "rows"];

async function status(service: Service, cookie: string): Promise<{ response: Response; text: string; body: StatusBody }> {
  const response = await service.request("GET", "/admin/request-finance", { headers: { cookie } });
  const text = await response.text();
  return { response, text, body: JSON.parse(text) as StatusBody };
}

describe("request_finance status (ENG-924)", () => {
  it("needs the admin browser session and is GET-only", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);
    const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;

    const anonymous = await service.request("GET", "/admin/request-finance");
    assert.equal(anonymous.status, 401);
    assert.equal(await errorCode(anonymous), "invalid_token");

    const member = await service.request("GET", "/admin/request-finance", { token });
    assert.equal(member.status, 401);
    assert.equal(await errorCode(member), "invalid_token");

    const ok = await status(service, cookie);
    assert.equal(ok.response.status, 200);
    assert.deepEqual(Object.keys(ok.body).sort(), STATUS_KEYS);

    const post = await service.request("POST", "/admin/request-finance", { headers: { cookie } });
    assert.equal(post.status, 405);
    assert.equal(await errorCode(post), "method_not_allowed");
  });

  it("reports cursor movement, rows and timestamps across natural scheduled ticks", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    const directory = service.directory();
    await directory.admit({ githubId: 10, login: "p10", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, maxActive: 50, now: service.clock.now - 86_400_000 });
    const base = service.clock.now - 10_000;
    insertRawRequests(
      service,
      Array.from({ length: 5003 }, (_, i): RawRow => [10, 0, base + i, 1000, 10, 100, 1010, "ok", "openrouter", 0, "ok"]),
    );
    assert.equal(count(service, "request_finance"), 0);
    const ids = (db(service).prepare("SELECT id FROM requests ORDER BY id").all() as { id: number }[]).map((row) => row.id);
    assert.equal(ids.length, 5003);

    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);

    const before = await status(service, cookie);
    assert.equal(before.response.status, 200);
    assert.deepEqual(before.body, { cursor: 0, done: false, rows: 0, lastTick: null, errorCount: 0, lastErrorAt: null });

    const at1 = service.clock.now;
    await scheduled(service, PROBE_CRON, at1);
    const first = await status(service, cookie);
    assert.deepEqual(first.body, {
      cursor: ids[4999],
      done: false,
      rows: 5000,
      lastTick: { at: new Date(at1).toISOString(), copied: 5000 },
      errorCount: 0,
      lastErrorAt: null,
    });

    const at2 = at1 + 10 * 60_000;
    service.clock.now = at2;
    await scheduled(service, PROBE_CRON, at2);
    const second = await status(service, cookie);
    assert.deepEqual(second.body, {
      cursor: ids[5002],
      done: true,
      rows: 5003,
      lastTick: { at: new Date(at2).toISOString(), copied: 3 },
      errorCount: 0,
      lastErrorAt: null,
    });

    const at3 = at2 + 10 * 60_000;
    service.clock.now = at3;
    await scheduled(service, PROBE_CRON, at3);
    const third = await status(service, cookie);
    assert.deepEqual(third.body, {
      cursor: ids[5002],
      done: true,
      rows: 5003,
      lastTick: { at: new Date(at3).toISOString(), copied: 0 },
      errorCount: 0,
      lastErrorAt: null,
    });
  });

  it("records a safe failure count when a tick fails, without the error message", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    const directory = service.directory();
    await directory.admit({ githubId: 10, login: "p10", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, maxActive: 50, now: service.clock.now - 86_400_000 });
    const base = service.clock.now - 10_000;
    insertRawRequests(service, [
      [10, 0, base, 1000, 10, 100, 1010, "ok", "openrouter", 0, "ok"],
      [10, 0, base + 1, 1000, 10, 100, 1010, "ok", "openrouter", 0, "ok"],
      [10, 0, base + 2, 1000, 10, 100, 1010, "ok", "openrouter", 0, "ok"],
    ]);
    const ids = (db(service).prepare("SELECT id FROM requests ORDER BY id").all() as { id: number }[]).map((row) => row.id);
    assert.equal(ids.length, 3);
    db(service).exec(`CREATE TRIGGER fail_finance BEFORE INSERT ON request_finance WHEN NEW.id = ${ids[0]} BEGIN SELECT RAISE(ABORT, 'boom secret detail'); END`);

    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);

    const at1 = service.clock.now;
    await scheduled(service, PROBE_CRON, at1);
    const failed = await status(service, cookie);
    assert.equal(failed.response.status, 200);
    assert.deepEqual(failed.body, {
      cursor: 0,
      done: false,
      rows: 0,
      lastTick: null,
      errorCount: 1,
      lastErrorAt: new Date(at1).toISOString(),
    });
    assert.equal(failed.text.includes("boom"), false, "no error message in the response");
    assert.equal(failed.text.includes("secret detail"), false, "no error detail in the response");

    db(service).exec("DROP TRIGGER fail_finance");
    const at2 = at1 + 10 * 60_000;
    service.clock.now = at2;
    await scheduled(service, PROBE_CRON, at2);
    const recovered = await status(service, cookie);
    assert.deepEqual(recovered.body, {
      cursor: ids[2],
      done: true,
      rows: 3,
      lastTick: { at: new Date(at2).toISOString(), copied: 3 },
      errorCount: 1,
      lastErrorAt: new Date(at1).toISOString(),
    });
  });

  it("content allowlist: aggregate counts only, no account ids or request fields, and GET mutates nothing", async () => {
    const service = await createService({ SPEED_PROBES: "false" });
    const directory = service.directory();
    const githubId = 987654321;
    await directory.admit({ githubId, login: "p987654321", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, maxActive: 50, now: service.clock.now - 86_400_000 });
    const base = service.clock.now - 10_000;
    insertRawRequests(service, [
      [githubId, 0, base, 777731, 31337, 100, 809068, "ok", "openrouter", 0, "ok"],
      [githubId, 0, base + 1, 777731, 31337, 100, 809068, "ok", "openrouter", 0, "ok"],
    ]);

    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);

    const at1 = service.clock.now;
    await scheduled(service, PROBE_CRON, at1);

    const first = await status(service, cookie);
    assert.equal(first.response.status, 200);
    assert.deepEqual(Object.keys(first.body).sort(), STATUS_KEYS);
    assert.equal(first.body.rows, 2);
    assert.equal(first.body.done, true);
    assert.equal(first.text.includes(String(githubId)), false, "no account id");
    assert.equal(first.text.includes("777731"), false, "no prompt tokens");
    assert.equal(first.text.includes("31337"), false, "no completion tokens");
    assert.equal(first.text.includes(MODEL), false, "no model name");
    assert.equal(/prompt/i.test(first.text), false, "no prompt field");
    assert.equal(/account/i.test(first.text), false, "no account field");
    assert.equal(/token/i.test(first.text), false, "no token field");

    const settingsBefore = db(service).prepare("SELECT key, value FROM settings ORDER BY key").all();
    const financeBefore = count(service, "request_finance");
    const requestsBefore = count(service, "requests");

    const second = await status(service, cookie);
    assert.deepEqual(second.body, first.body, "GET is stable");
    assert.deepEqual(db(service).prepare("SELECT key, value FROM settings ORDER BY key").all(), settingsBefore, "GET mutates no settings");
    assert.equal(count(service, "request_finance"), financeBefore, "GET mutates no request_finance rows");
    assert.equal(count(service, "requests"), requestsBefore, "GET mutates no requests rows");
  });
});
