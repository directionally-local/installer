import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, NOW, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
const {
  HEARTBEAT_AUTH_CHECK,
  HEARTBEAT_CRON,
  HEARTBEAT_ESCALATE_MS,
  HEARTBEAT_MENTIONS,
  HEARTBEAT_MIN_INTERVAL_MS,
  HEARTBEAT_OBJECT_NAME,
  HEARTBEAT_RUNBOOK_LINE,
  HEARTBEAT_STALE_MS,
  evaluateHeartbeat,
  parseHeartbeat,
  runHeartbeatWatch,
} = await import("../src/heartbeat.js");
const { PROBE_CRON } = await import("../src/probes.js");
const { STATUS_CRON } = await import("../src/status-probe.js");

/**
 * ENG-1204: the off-box dead-man alert for dl-test. A 1-minute beat from dl-test goes to
 * POST /admin/heartbeat; the 2-minute cron alerts #product-eng (Ash + Mateo) on 4 minutes of
 * silence or a check failing on 2 consecutive beats, once per incident plus one recovery line,
 * and one escalation at 20 minutes.
 */

const ENG_HOOK = "https://hooks.slack.com/services/eng";
const ALERTS_HOOK = "https://hooks.slack.com/services/alerts";
const KEY = { TOKEN_SIGNING_KEY: "x".repeat(32), OPENROUTER_API_KEY: "k", GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret" };
const MINUTE = 60_000;

async function serviceWithHook(hook = ENG_HOOK): Promise<Service> {
  return createService({ ...KEY, PRODUCT_ENG_WEBHOOK_URL: hook });
}

async function tick(service: Service, at: number): Promise<void> {
  // The handler reads the harness clock for "now"; move it to the tick's time first.
  service.clock.now = at;
  await (service.handler as unknown as { scheduled(controller: { cron: string; scheduledTime: number }, env: never): Promise<void> }).scheduled({ cron: HEARTBEAT_CRON, scheduledTime: at }, service.env as never);
}

async function beat(service: Service, cookie: string, body: Record<string, unknown>, at?: number): Promise<{ status: number; body: Record<string, unknown> }> {
  if (at !== undefined) service.clock.now = at;
  const response = await service.request("POST", "/admin/heartbeat", { headers: { cookie }, body });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const okBeat = (at: number, checks: Record<string, boolean> = { devnull: true, sshd: true, units_ok: true, disk_ok: true, inodes_ok: true }, extra: Record<string, unknown> = {}) => ({
  source: "dl-test",
  ts: at,
  bootId: "boot-1",
  checks,
  ...extra,
});

const posts = (service: Service) => service.calls.webhooks.filter((hook) => hook.url === ENG_HOOK || hook.url === ALERTS_HOOK).map((hook) => String(hook.body.text));

describe("ENG-1204: heartbeat payload validation", () => {
  it("accepts a valid beat and rejects malformed bodies", () => {
    assert.ok(parseHeartbeat(okBeat(NOW)));
    assert.deepEqual(parseHeartbeat(okBeat(NOW))!.checks, { devnull: true, sshd: true, units_ok: true, disk_ok: true, inodes_ok: true });
    assert.equal(parseHeartbeat(undefined), undefined);
    assert.equal(parseHeartbeat({ source: "", ts: NOW, checks: { a: true } }), undefined);
    assert.equal(parseHeartbeat({ source: "dl-test", ts: "now", checks: { a: true } }), undefined);
    assert.equal(parseHeartbeat({ source: "dl-test", ts: NOW, checks: {} }), undefined);
    assert.equal(parseHeartbeat({ source: "dl-test", ts: NOW, checks: { a: "yes" } }), undefined);
    assert.equal(parseHeartbeat({ source: "dl-test", ts: NOW, checks: { a: true }, detail: { a: 5 } }), undefined);
    assert.equal(parseHeartbeat({ source: "x".repeat(65), ts: NOW, checks: { a: true } }), undefined);
    assert.ok(parseHeartbeat({ source: "dl-test", ts: NOW, checks: { a: true }, detail: { a: "4% disk" } }));
  });
});

describe("ENG-1204: evaluateHeartbeat rules", () => {
  const rec = (receivedAt: number, checks: Record<string, boolean>, prevChecks?: Record<string, boolean>, source = "dl-test") => ({
    source,
    receivedAt,
    clientTs: receivedAt,
    bootId: "b1",
    checks,
    ...(prevChecks ? { prevChecks } : {}),
  });

  it("is silent (and alerts) with no beat at all, and once the last beat is 4 minutes old", () => {
    const none = evaluateHeartbeat({ now: NOW });
    assert.equal(none.silent, true);
    assert.equal(none.shouldAlert, true);
    assert.equal(none.reason, "stale");
    assert.equal(evaluateHeartbeat({ now: NOW, record: rec(NOW - HEARTBEAT_STALE_MS + 1, { a: true }) }).silent, false);
    const old = evaluateHeartbeat({ now: NOW, record: rec(NOW - HEARTBEAT_STALE_MS, { a: true }) });
    assert.equal(old.silent, true);
    assert.equal(old.shouldAlert, true);
  });

  it("alerts once for an open silent incident, escalates once at 20 minutes, then recovers once", () => {
    const openedAt = NOW - HEARTBEAT_ESCALATE_MS + 2 * MINUTE;
    // Already open: no repeat, not yet 20 min.
    const open = evaluateHeartbeat({ now: NOW, record: rec(NOW - 10 * MINUTE, { a: true }), incident: { active: true, kind: "stale", openedAt } });
    assert.equal(open.shouldAlert, false);
    assert.equal(open.shouldEscalate, false);
    assert.equal(open.recovered, false);
    // At 20 minutes: exactly one escalation.
    const at20 = evaluateHeartbeat({ now: openedAt + HEARTBEAT_ESCALATE_MS, record: rec(openedAt - MINUTE, { a: true }), incident: { active: true, kind: "stale", openedAt } });
    assert.equal(at20.shouldEscalate, true);
    assert.equal(at20.shouldAlert, false);
    const after = evaluateHeartbeat({ now: openedAt + HEARTBEAT_ESCALATE_MS + 2 * MINUTE, record: rec(openedAt - MINUTE, { a: true }), incident: { active: true, kind: "stale", openedAt, escalatedAt: openedAt + HEARTBEAT_ESCALATE_MS } });
    assert.equal(after.shouldEscalate, false);
    // A beat returns: one recovery, no alert.
    const back = evaluateHeartbeat({ now: NOW, record: rec(NOW, { a: true }, { a: true }), incident: { active: true, kind: "stale", openedAt } });
    assert.equal(back.silent, false);
    assert.equal(back.recovered, true);
    assert.equal(back.shouldAlert, false);
    assert.equal(back.shouldEscalate, false);
    // After recovery (incident cleared) nothing more.
    assert.equal(evaluateHeartbeat({ now: NOW, record: rec(NOW, { a: true }, { a: true }) }).recovered, false);
  });

  it("needs a check false on 2 consecutive beats to alert, and names only those checks", () => {
    const one = evaluateHeartbeat({ now: NOW, record: rec(NOW, { devnull: false, sshd: true }, { devnull: true, sshd: true }) });
    assert.equal(one.reason, "ok");
    assert.deepEqual(one.failing, []);
    assert.equal(one.shouldAlert, false);
    const two = evaluateHeartbeat({ now: NOW, record: rec(NOW, { devnull: false, sshd: true, disk_ok: false }, { devnull: false, sshd: true, disk_ok: true }) });
    assert.equal(two.reason, "failing");
    assert.deepEqual(two.failing, ["devnull"]);
    assert.equal(two.shouldAlert, true);
    // Open failing incident: quiet while it stays failing, even if the failing set changes.
    const open = evaluateHeartbeat({ now: NOW, record: rec(NOW, { devnull: false, sshd: false }, { devnull: false, sshd: true }), incident: { active: true, kind: "failing", openedAt: NOW - 2 * MINUTE, failing: ["devnull"] } });
    assert.equal(open.shouldAlert, false);
    assert.equal(open.shouldEscalate, false);
    const recov = evaluateHeartbeat({ now: NOW, record: rec(NOW, { devnull: true }, { devnull: false }), incident: { active: true, kind: "failing", openedAt: NOW - 2 * MINUTE, failing: ["devnull"] } });
    assert.equal(recov.recovered, true);
    assert.equal(recov.shouldAlert, false);
  });

  it("a kind switch opens a new incident alert (beat returns but checks fail, or checks pass but beats stop)", () => {
    const staleRecord = rec(NOW - 10 * MINUTE, { a: true });
    const becameFailing = evaluateHeartbeat({ now: NOW, record: rec(NOW, { devnull: false }, { devnull: false }), incident: { active: true, kind: "stale", openedAt: NOW - 12 * MINUTE } });
    assert.equal(becameFailing.shouldAlert, true);
    assert.equal(becameFailing.reason, "failing");
    assert.equal(becameFailing.shouldEscalate, false);
    const wentSilent = evaluateHeartbeat({ now: NOW, record: staleRecord, incident: { active: true, kind: "failing", openedAt: NOW - 12 * MINUTE, failing: ["devnull"] } });
    assert.equal(wentSilent.shouldAlert, true);
    assert.equal(wentSilent.reason, "stale");
  });
});

describe("ENG-1204: admin endpoint and 2-minute cron end to end", () => {
  it("requires the heartbeat key or admin auth, validates the body, and stores beats with a 30-second floor", async () => {
    const service = await serviceWithHook();
    const cookie = await adminCookie(service);
    // A POST with no credential is refused (401) AND stored as a refusal beat (auth: false).
    const unauth = await service.request("POST", "/admin/heartbeat", { body: okBeat(service.clock.now) });
    assert.equal(unauth.status, 401);
    const afterRefusal = (await (await service.request("GET", "/admin/heartbeat", { headers: { cookie } })).json()) as { record?: { checks: Record<string, boolean>; detail?: Record<string, string> } };
    assert.deepEqual(afterRefusal.record?.checks, { [HEARTBEAT_AUTH_CHECK]: false });
    assert.match(afterRefusal.record?.detail?.[HEARTBEAT_AUTH_CHECK] ?? "", /HEARTBEAT_KEY is not set on the Worker/);
    const bad = await beat(service, cookie, { source: "dl-test", ts: service.clock.now, checks: {} }, NOW + MINUTE);
    assert.equal(bad.status, 400);
    const first = await beat(service, cookie, okBeat(service.clock.now), NOW + 2 * MINUTE);
    assert.equal(first.status, 200);
    assert.equal(first.body.ok, true);
    // 10 s later: ignored (429), previousReceivedAt says when the stored one came from.
    const early = await beat(service, cookie, okBeat(service.clock.now), NOW + 2 * MINUTE + 10_000);
    assert.equal(early.status, 429);
    assert.equal(early.body.ok, false);
    assert.equal(early.body.previousReceivedAt, NOW + 2 * MINUTE);
    // 2 minutes later: accepted; the stored record keeps the previous beat's checks as prevChecks.
    const second = await beat(service, cookie, okBeat(service.clock.now, { devnull: false, sshd: true }), NOW + 4 * MINUTE);
    assert.equal(second.status, 200);
    const state = (await (await service.request("GET", "/admin/heartbeat", { headers: { cookie } })).json()) as { record?: { receivedAt: number; source: string; checks: Record<string, boolean>; prevChecks?: Record<string, boolean>; bootId?: string } };
    assert.equal(state.record?.receivedAt, NOW + 4 * MINUTE);
    assert.equal(state.record?.source, "dl-test");
    assert.equal(state.record?.bootId, "boot-1");
    assert.deepEqual(state.record?.checks, { devnull: false, sshd: true });
    assert.deepEqual(state.record?.prevChecks, { devnull: true, sshd: true, units_ok: true, disk_ok: true, inodes_ok: true });
    // GET without auth is refused too.
    assert.equal((await service.request("GET", "/admin/heartbeat")).status, 401);
    // The heartbeat state lives in the HEARTBEAT DO, never the Directory.
    assert.equal(service.namespaces.HEARTBEAT!.instances.size, 1);
  });

  it("the beat accepts the dedicated HEARTBEAT_KEY without an admin login; a wrong key is a named auth failure, not silence", async () => {
    const service = await createService({ ...KEY, PRODUCT_ENG_WEBHOOK_URL: ENG_HOOK, HEARTBEAT_KEY: "h".repeat(40) });
    service.clock.now = NOW;
    const withKey = (body: Record<string, unknown>, key: string) => service.request("POST", "/admin/heartbeat", { headers: { authorization: `Bearer ${key}` }, body });
    // The right key works with no admin session at all.
    const ok = await withKey(okBeat(NOW), "h".repeat(40));
    assert.equal(ok.status, 200);
    // Two wrong-key beats in a row: the box is alive, its credential is not.
    service.clock.now = NOW + 2 * MINUTE;
    assert.equal((await withKey(okBeat(service.clock.now), "wrong-key")).status, 401);
    await tick(service, NOW + 3 * MINUTE);
    assert.deepEqual(posts(service), [], "one refused beat does not alert yet");
    service.clock.now = NOW + 4 * MINUTE;
    assert.equal((await withKey(okBeat(service.clock.now), "wrong-key")).status, 401);
    await tick(service, NOW + 5 * MINUTE);
    const texts = posts(service);
    assert.equal(texts.length, 1, JSON.stringify(texts));
    assert.match(texts[0]!, /dl-test heartbeat check failing on 2 consecutive beats: auth \(beat refused: wrong credential \(401\)\)\./);
    assert.equal(texts[0]!.includes("heartbeat silent"), false, "a refused beat is an auth failure, not silence");
    // The right key again: one recovered line, then nothing.
    service.clock.now = NOW + 6 * MINUTE;
    assert.equal((await withKey(okBeat(service.clock.now), "h".repeat(40))).status, 200);
    await tick(service, NOW + 7 * MINUTE);
    assert.equal(posts(service).length, 2);
    assert.match(posts(service)[1]!, /^dl-test heartbeat recovered: checks pass again \(auth\)\.$/);
  });

  it("the watcher reads only the HEARTBEAT DO (works with no DIRECTORY binding at all)", async () => {
    const service = await serviceWithHook();
    const stub = service.namespaces.HEARTBEAT!.getByName(HEARTBEAT_OBJECT_NAME) as { state(): Promise<{ record?: unknown; incident?: unknown }>; saveIncident(input: { incident: unknown }): Promise<void> };
    const out = await runHeartbeatWatch({ HEARTBEAT: { getByName: () => stub as never }, PRODUCT_ENG_WEBHOOK_URL: ENG_HOOK }, async () => new Response("ok"), () => NOW);
    assert.equal(out.posted, "alert");
    assert.equal(out.evaluated.shouldAlert, true);
  });

  it("silent box: one alert to #product-eng with Ash and Mateo and the runbook line, no repeats, the 20-minute escalation, then one recovery line", async () => {
    const service = await serviceWithHook();
    const cookie = await adminCookie(service);
    service.clock.now = NOW;
    assert.equal((await beat(service, cookie, okBeat(NOW), NOW)).status, 200);
    // Beats every 2 minutes up to NOW + 20 min: no alert.
    for (let t = NOW + 2 * MINUTE; t <= NOW + 20 * MINUTE; t += 2 * MINUTE) {
      assert.equal((await beat(service, cookie, okBeat(t), t)).status, 200);
      await tick(service, t);
    }
    assert.deepEqual(posts(service), []);
    // The box goes dark after the last beat at NOW + 20 min. At +23 min it is not stale yet.
    await tick(service, NOW + 23 * MINUTE);
    assert.deepEqual(posts(service), []);
    // At +24 min (4 min of silence): one alert.
    await tick(service, NOW + 24 * MINUTE);
    const afterAlert = posts(service);
    assert.equal(afterAlert.length, 1, JSON.stringify(afterAlert));
    assert.ok(afterAlert[0]!.includes(HEARTBEAT_MENTIONS), afterAlert[0]);
    assert.ok(afterAlert[0]!.includes("<@U0CM8BFKG85>"));
    assert.ok(afterAlert[0]!.includes("<@U0CU6TC4JMP>"));
    assert.match(afterAlert[0]!, /dl-test heartbeat silent \(no beat for 4 min\): last beat \d\d:\d\d UTC, boot boot-1\./);
    assert.ok(afterAlert[0]!.includes(HEARTBEAT_RUNBOOK_LINE), afterAlert[0]);
    assert.equal(afterAlert[0]!.includes("escalate to Sina"), false, "the first alert does not name Sina");
    // Next ticks: no repeat while the incident stays open.
    for (let t = NOW + 26 * MINUTE; t < NOW + 44 * MINUTE; t += 2 * MINUTE) await tick(service, t);
    assert.equal(posts(service).length, 1);
    // At 20 min after the alert: one follow-up line for Ash and Mateo (plain text, no Sina wording).
    await tick(service, NOW + 44 * MINUTE);
    const afterEsc = posts(service);
    assert.equal(afterEsc.length, 2, JSON.stringify(afterEsc));
    assert.match(afterEsc[1]!, /dl-test heartbeat follow-up \(20 min\): still silent since \d\d:\d\d UTC \(no beat for 24 min\)\. Same alert as above; Runbook: /);
    assert.ok(afterEsc[1]!.includes(HEARTBEAT_MENTIONS));
    assert.equal(afterEsc[1]!.includes("Sina"), false, "no automatic escalation to Sina wording");
    assert.equal(afterEsc[1]!.includes("unreachable"), false);
    await tick(service, NOW + 46 * MINUTE);
    assert.equal(posts(service).length, 2, "the follow-up is sent once");
    // The box comes back: one recovered line, plain, no mentions.
    assert.equal((await beat(service, cookie, okBeat(NOW + 48 * MINUTE), NOW + 48 * MINUTE)).status, 200);
    await tick(service, NOW + 49 * MINUTE);
    const afterRec = posts(service);
    assert.equal(afterRec.length, 3, JSON.stringify(afterRec));
    assert.match(afterRec[2]!, /^dl-test heartbeat recovered: beats are back after \d+ min dark\.$/);
    await tick(service, NOW + 51 * MINUTE);
    assert.equal(posts(service).length, 3);
  });

  it("failing check: alerts only on the second consecutive failing beat and names the check (with its detail)", async () => {
    const service = await serviceWithHook();
    const cookie = await adminCookie(service);
    service.clock.now = NOW;
    assert.equal((await beat(service, cookie, okBeat(NOW), NOW)).status, 200);
    // First failing beat: a single failure does not alert.
    assert.equal((await beat(service, cookie, okBeat(NOW + 2 * MINUTE, { devnull: true, sshd: false, units_ok: true, disk_ok: true, inodes_ok: true }, { detail: { sshd: "no key" } }), NOW + 2 * MINUTE)).status, 200);
    await tick(service, NOW + 3 * MINUTE);
    assert.deepEqual(posts(service), []);
    // Second consecutive failing beat: alert names sshd with its detail.
    assert.equal((await beat(service, cookie, okBeat(NOW + 4 * MINUTE, { devnull: true, sshd: false, units_ok: true, disk_ok: true, inodes_ok: true }, { detail: { sshd: "no key" } }), NOW + 4 * MINUTE)).status, 200);
    await tick(service, NOW + 5 * MINUTE);
    const after = posts(service);
    assert.equal(after.length, 1, JSON.stringify(after));
    assert.ok(after[0]!.includes(HEARTBEAT_MENTIONS));
    assert.match(after[0]!, /dl-test heartbeat check failing on 2 consecutive beats: sshd \(no key\)\./);
    assert.ok(after[0]!.includes(HEARTBEAT_RUNBOOK_LINE));
    assert.equal(after[0]!.includes("devnull"), false, "only the failing check is named");
    // Still failing on the next beats: no repeat.
    for (let t = NOW + 6 * MINUTE; t <= NOW + 12 * MINUTE; t += 2 * MINUTE) {
      await beat(service, cookie, okBeat(t, { devnull: true, sshd: false, units_ok: true, disk_ok: true, inodes_ok: true }), t);
      await tick(service, t + 1 * MINUTE);
    }
    assert.equal(posts(service).length, 1);
    // Checks pass again: one recovered line naming the checks.
    assert.equal((await beat(service, cookie, okBeat(NOW + 14 * MINUTE), NOW + 14 * MINUTE)).status, 200);
    await tick(service, NOW + 15 * MINUTE);
    const afterRec = posts(service);
    assert.equal(afterRec.length, 2, JSON.stringify(afterRec));
    assert.match(afterRec[1]!, /^dl-test heartbeat recovered: checks pass again \(sshd\)\.$/);
  });

  it("falls back to SLACK_ALERT_WEBHOOK_URL and never posts to the owner alert webhook or emails", async () => {
    const service = await createService({ ...KEY, SLACK_ALERT_WEBHOOK_URL: ALERTS_HOOK, ALERT_WEBHOOK_URL: "https://alerts.test/owner" }, { email: true });
    service.clock.now = NOW;
    await tick(service, NOW + 10 * MINUTE); // no beat ever: silent alert
    const texts = posts(service);
    assert.equal(texts.length, 1, JSON.stringify(texts));
    assert.match(texts[0]!, /no heartbeat ever received/);
    assert.equal(service.calls.webhooks.filter((hook) => hook.url === "https://alerts.test/owner").length, 0);
    assert.equal(service.calls.emails.length, 0);
  });

  it("HEARTBEAT_WATCH=false (staging) skips the cron, but POST /admin/heartbeat/check still runs it on demand", async () => {
    const service = await createService({ ...KEY, PRODUCT_ENG_WEBHOOK_URL: ENG_HOOK, HEARTBEAT_WATCH: "false" });
    service.clock.now = NOW;
    await tick(service, NOW);
    assert.deepEqual(posts(service), []);
    const cookie = await adminCookie(service);
    const res = await service.request("POST", "/admin/heartbeat/check", { headers: { cookie } });
    assert.equal(res.status, 200);
    const out = (await res.json()) as { posted: string; evaluated: { shouldAlert: boolean } };
    assert.equal(out.posted, "alert");
    assert.equal(out.evaluated.shouldAlert, true);
    assert.equal(posts(service).length, 1);
  });

  it("on staging (SITE_BASE_URL https://staging.dl.new) every post starts with TEST (not real):", async () => {
    const service = await createService({
      ...KEY,
      SITE_BASE_URL: "https://staging.dl.new",
      SIGNIN_EMAIL_CAPTURE: "true",
      HEARTBEAT_WATCH: "false",
      PRODUCT_ENG_WEBHOOK_URL: ENG_HOOK,
    });
    service.clock.now = NOW;
    const cookie = await adminCookie(service);
    const res = await service.request("POST", "/admin/heartbeat/check", { headers: { cookie } });
    assert.equal(res.status, 200);
    const texts = posts(service);
    assert.equal(texts.length, 1, JSON.stringify(texts));
    assert.ok(texts[0]!.startsWith("TEST (not real): <@U0CM8BFKG85> <@U0CU6TC4JMP> dl-test heartbeat silent"), texts[0]);
  });

  it("no webhook configured: logs and posts nothing, and keeps the incident open for the next run", async () => {
    const service = await createService({ ...KEY });
    service.clock.now = NOW;
    const out = await runHeartbeatWatch(service.env as never, async () => { throw new Error("no webhook should be called"); }, () => service.clock.now);
    assert.equal(out.posted, "none");
    assert.equal(out.evaluated.shouldAlert, true);
  });
});

describe("ENG-1204: the heartbeat cron expression", () => {
  const minutes = (expr: string): number[] => {
    const field = expr.trim().split(/\s+/)[0]!;
    const out = new Set<number>();
    for (const part of field.split(",")) {
      const [range, stepRaw] = part.split("/");
      const step = stepRaw === undefined ? 1 : Number(stepRaw);
      let lo = 0;
      let hi = 59;
      if (range !== "*") {
        const [a, b] = range!.split("-");
        lo = Number(a);
        hi = b === undefined ? lo : Number(b);
      }
      for (let m = lo; m <= hi; m += step) out.add(m);
    }
    return [...out].sort((a, b) => a - b);
  };

  it("runs about every 2 minutes and never on the same minute as the 10-minute tick or the status probes", () => {
    const hb = minutes(HEARTBEAT_CRON);
    const probe = minutes(PROBE_CRON);
    const status = minutes(STATUS_CRON);
    assert.deepEqual(hb.filter((m) => probe.includes(m)), [], "no minute fires both PROBE_CRON and HEARTBEAT_CRON");
    assert.deepEqual(hb.filter((m) => status.includes(m)), [], "no minute fires both STATUS_CRON and HEARTBEAT_CRON");
    assert.equal(hb.includes(0), false, "minute 0 stays free of the 01:00 digest");
    assert.equal(hb.length, 26, "26 runs an hour");
    // Largest gap between consecutive runs (wrapping the hour) is 3 minutes: a beat 4 minutes old
    // is caught by the next run, a couple of minutes later.
    const gaps = hb.map((m, i) => ((i + 1 < hb.length ? hb[i + 1]! : hb[0]! + 60) - m));
    assert.ok(Math.max(...gaps) <= 3, `largest gap ${Math.max(...gaps)} min`);
  });

  it("HEARTBEAT_MIN_INTERVAL_MS is 30 seconds and stale/escalate are 4 and 20 minutes", () => {
    assert.equal(HEARTBEAT_MIN_INTERVAL_MS, 30_000);
    assert.equal(HEARTBEAT_STALE_MS, 4 * 60_000);
    assert.equal(HEARTBEAT_ESCALATE_MS, 20 * 60_000);
  });
});
