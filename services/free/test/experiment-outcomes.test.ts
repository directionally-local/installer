import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { parseVersion, R1_LINE_SHIPPED_AT, versionAtLeast } from "../src/experiment-outcomes.js";

/**
 * ENG-771: GET /admin/experiments/outcomes — per-arm outcome counts for experiments A1 (nudge)
 * and R1 (tokens-left line). Assigned-account cohorts; counts only, no logins.
 */

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const NUDGE_STARTS = NOW - 10 * DAY;
const BASE = NOW - 10 * DAY;

type Db = {
  prepare(sql: string): {
    all(...args: unknown[]): Array<Record<string, unknown>>;
    get(...args: unknown[]): Record<string, unknown> | undefined;
    run(...args: unknown[]): unknown;
  };
};
const directoryDb = (service: Service): Db => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: Db } }).state.db;

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ NUDGE_EXPERIMENT_STARTS_AT: String(NUDGE_STARTS), ...vars });
  service.clock.now = NOW;
  return service;
}

async function admit(service: Service, githubId: number, at: number): Promise<void> {
  const result = (await service.directory().admit({
    githubId,
    login: `p${githubId}`,
    isAdmin: false,
    inviteCode: undefined,
    clientDeviceId: null,
    accountTooNew: false,
    openAdmission: true,
    inviteOnly: false,
    maxActive: 50,
    now: at,
  })) as { ok: boolean };
  assert.equal(result.ok, true, `admit ${githubId}`);
}

async function funnel(service: Service, id: string, at: number, event: "a1_assigned" | "r1_assigned" | "r1_shown" | "d1_assigned", account: number, props: Record<string, string>): Promise<void> {
  await service.directory().funnelEvent({ id, at, event, account, props });
}

function setPerson(service: Service, githubId: number, fields: { first_request_at?: number | null; email_stop?: number; email_stop_at?: number | null }): void {
  const db = directoryDb(service);
  if (fields.first_request_at !== undefined) db.prepare("UPDATE people SET first_request_at = ? WHERE github_id = ?").run(fields.first_request_at, githubId);
  if (fields.email_stop !== undefined) db.prepare("UPDATE people SET email_stop = ? WHERE github_id = ?").run(fields.email_stop, githubId);
  if (fields.email_stop_at !== undefined) db.prepare("UPDATE people SET email_stop_at = ? WHERE github_id = ?").run(fields.email_stop_at, githubId);
}

function setDlVersion(service: Service, githubId: number, version: string | null, at: number): void {
  directoryDb(service)
    .prepare("INSERT INTO agent_pick_people (github_id, first_agent, first_at, first_run, last_agent, last_at, found, dl_version) VALUES (?, 'claude-code', ?, 1, 'claude-code', ?, NULL, ?)")
    .run(githubId, at, at, version);
}

async function record(service: Service, githubId: number, at: number): Promise<void> {
  await service.directory().recordRequest({ githubId, isAdmin: false, at, model: MODEL, promptTokens: 100, completionTokens: 10, cachedTokens: 0, chargedTokens: 110, costUsd: 0.001, status: "ok", latencyMs: 100 });
}

describe("experimentOutcomes: A1 (nudge)", () => {
  it("counts assigned, d1, h72 and unsub7d per arm, deduping accounts and skipping bad variants", async () => {
    const service = await world();

    // Treatment: 101 activates inside d1, 102 inside h72 but not d1, 105 is too recent for any window.
    await admit(service, 101, BASE);
    await funnel(service, "a1:101", BASE, "a1_assigned", 101, { variant: "treatment" });
    await funnel(service, "a1:101:dup", BASE + 3_600_000, "a1_assigned", 101, { variant: "control" });
    setPerson(service, 101, { first_request_at: BASE + 12 * 3_600_000 });

    await admit(service, 102, BASE);
    await funnel(service, "a1:102", BASE, "a1_assigned", 102, { variant: "treatment" });
    setPerson(service, 102, { first_request_at: BASE + 2 * DAY });

    await admit(service, 105, NOW - 12 * 3_600_000);
    await funnel(service, "a1:105", NOW - 12 * 3_600_000, "a1_assigned", 105, { variant: "treatment" });

    // Control: 103 unsubscribes inside 7d, 104 outside 7d, 106 is d1-eligible but not h72-eligible,
    // 108 activates after h72.
    await admit(service, 103, BASE);
    await funnel(service, "a1:103", BASE, "a1_assigned", 103, { variant: "control" });
    setPerson(service, 103, { email_stop: 1, email_stop_at: BASE + 3 * DAY });

    await admit(service, 104, BASE);
    await funnel(service, "a1:104", BASE, "a1_assigned", 104, { variant: "control" });
    setPerson(service, 104, { email_stop: 1, email_stop_at: BASE + 8 * DAY });

    await admit(service, 106, NOW - 2 * DAY);
    await funnel(service, "a1:106", NOW - 2 * DAY, "a1_assigned", 106, { variant: "control" });
    setPerson(service, 106, { first_request_at: NOW - 2 * DAY + 3_600_000 });

    await admit(service, 108, BASE);
    await funnel(service, "a1:108", BASE, "a1_assigned", 108, { variant: "control" });
    setPerson(service, 108, { first_request_at: BASE + 4 * DAY });

    // A bad variant is skipped entirely.
    await admit(service, 107, BASE);
    await funnel(service, "a1:107", BASE, "a1_assigned", 107, { variant: "other" });

    const report = await service.directory().experimentOutcomes({ now: NOW, nudgeStartsAt: NUDGE_STARTS });
    assert.equal(report.a1.startsAt, new Date(NUDGE_STARTS).toISOString());
    assert.deepEqual(report.a1.arms.treatment, {
      assigned: 3,
      d1: { eligible: 2, firstRequest: 1 },
      h72: { eligible: 2, firstRequest: 2 },
      unsub7d: { eligible: 2, unsubscribed: 0 },
    });
    assert.deepEqual(report.a1.arms.control, {
      assigned: 4,
      d1: { eligible: 4, firstRequest: 1 },
      h72: { eligible: 3, firstRequest: 0 },
      unsub7d: { eligible: 3, unsubscribed: 1 },
    });
  });

  it("reports a1.startsAt null when the nudge experiment has not started", async () => {
    const service = await world();
    const report = await service.directory().experimentOutcomes({ now: NOW, nudgeStartsAt: 0 });
    assert.equal(report.a1.startsAt, null);
    assert.equal(report.r1.startsAt, "2026-12-10T03:18:25.000Z");
  });
});

describe("experimentOutcomes: D1 (activation nudge, ENG-951)", () => {
  it("counts assigned and d7 first request per arm, deduping accounts and skipping bad variants", async () => {
    const service = await world();

    // Treatment: 401 activates inside 7 days; 402 activates after 7 days; 405 is too recent for the d7 window.
    await admit(service, 401, BASE);
    await funnel(service, "d1:401", BASE, "d1_assigned", 401, { variant: "treatment" });
    await funnel(service, "d1:401:dup", BASE + 3_600_000, "d1_assigned", 401, { variant: "control" });
    setPerson(service, 401, { first_request_at: BASE + 2 * DAY });

    await admit(service, 402, BASE);
    await funnel(service, "d1:402", BASE, "d1_assigned", 402, { variant: "treatment" });
    setPerson(service, 402, { first_request_at: BASE + 8 * DAY });

    await admit(service, 405, NOW - 2 * DAY);
    await funnel(service, "d1:405", NOW - 2 * DAY, "d1_assigned", 405, { variant: "treatment" });

    // Control: 403 activates inside 7 days; 404 never does; 406 has a bad variant and is skipped.
    await admit(service, 403, BASE);
    await funnel(service, "d1:403", BASE, "d1_assigned", 403, { variant: "control" });
    setPerson(service, 403, { first_request_at: BASE + 6 * DAY });

    await admit(service, 404, BASE);
    await funnel(service, "d1:404", BASE, "d1_assigned", 404, { variant: "control" });

    await admit(service, 406, BASE);
    await funnel(service, "d1:406", BASE, "d1_assigned", 406, { variant: "other" });

    const report = await service.directory().experimentOutcomes({ now: NOW, nudgeStartsAt: NUDGE_STARTS });
    assert.deepEqual(report.d1.arms.treatment, { assigned: 3, d7: { eligible: 2, firstRequest: 1 } });
    assert.deepEqual(report.d1.arms.control, { assigned: 2, d7: { eligible: 2, firstRequest: 1 } });
  });
});

describe("experimentOutcomes: R1 (tokens-left line)", () => {
  it("counts assigned, shown and week1 active per arm, filtering old dl versions", async () => {
    const service = await world();
    const assignedDay = Math.floor(BASE / DAY);

    // Treatment: 201 active on day 6 (counts), 202 active on day 7 (does not), 205 too recent.
    await admit(service, 201, BASE);
    await funnel(service, "r1:201", BASE, "r1_assigned", 201, { arm: "treatment" });
    await funnel(service, "r1:201:dup", BASE + 3_600_000, "r1_assigned", 201, { arm: "control" });
    await funnel(service, "r1:201:shown", BASE + 60_000, "r1_shown", 201, { arm: "treatment" });
    setDlVersion(service, 201, "0.79.0", BASE);
    await record(service, 201, (assignedDay + 6) * DAY + 1_000);

    await admit(service, 202, BASE);
    await funnel(service, "r1:202", BASE, "r1_assigned", 202, { arm: "treatment" });
    await funnel(service, "r1:202:shown", BASE + 60_000, "r1_shown", 202, { arm: "treatment" });
    setDlVersion(service, 202, "0.88.0", BASE);
    await record(service, 202, (assignedDay + 7) * DAY + 1_000);

    await admit(service, 205, NOW - 2 * DAY);
    await funnel(service, "r1:205", NOW - 2 * DAY, "r1_assigned", 205, { arm: "treatment" });
    await funnel(service, "r1:205:shown", NOW - 2 * DAY + 60_000, "r1_shown", 205, { arm: "treatment" });
    setDlVersion(service, 205, "v0.79.0", NOW - 2 * DAY);
    await record(service, 205, Math.floor((NOW - 2 * DAY) / DAY) * DAY + 1_000);

    // Control: 203 has no dl_version row (kept) and is active on day 0; 206 has an unparseable
    // version (kept) and no activity; 204 reports 0.75.0 and is excluded.
    await admit(service, 203, BASE);
    await funnel(service, "r1:203", BASE, "r1_assigned", 203, { arm: "control" });
    await record(service, 203, assignedDay * DAY + 1_000);

    await admit(service, 206, BASE);
    await funnel(service, "r1:206", BASE, "r1_assigned", 206, { arm: "control" });
    setDlVersion(service, 206, "garbage", BASE);

    await admit(service, 204, BASE);
    await funnel(service, "r1:204", BASE, "r1_assigned", 204, { arm: "control" });
    await funnel(service, "r1:204:shown", BASE + 60_000, "r1_shown", 204, { arm: "control" });
    setDlVersion(service, 204, "0.75.0", BASE);
    await record(service, 204, assignedDay * DAY + 1_000);

    // A bad arm is skipped entirely.
    await admit(service, 207, BASE);
    await funnel(service, "r1:207", BASE, "r1_assigned", 207, { arm: "other" });

    const report = await service.directory().experimentOutcomes({ now: NOW, nudgeStartsAt: NUDGE_STARTS });
    assert.equal(report.r1.startsAt, "2026-12-10T03:18:25.000Z");
    assert.deepEqual(report.r1.arms.treatment, {
      assigned: 3,
      shown: 3,
      week1: { eligible: 2, active: 1 },
    });
    assert.deepEqual(report.r1.arms.control, {
      assigned: 2,
      shown: 0,
      week1: { eligible: 2, active: 1 },
    });
  });
});

describe("experimentOutcomes: internal accounts", () => {
  it("leaves internal service accounts out of both cohorts, like the funnel counts", async () => {
    const service = await world();
    await admit(service, 401, BASE);
    await funnel(service, "a1:401", BASE, "a1_assigned", 401, { variant: "treatment" });
    await admit(service, 402, BASE);
    await funnel(service, "r1:402", BASE, "r1_assigned", 402, { arm: "control" });
    const flagged = await service.directory().flagInternalAccount({
      githubId: 401,
      name: "eng771 internal",
      actor: { githubId: 1, login: "owner", now: BASE },
    });
    assert.equal(flagged.flagged, true);
    assert.equal(
      (await service.directory().flagInternalAccount({ githubId: 402, name: "eng771 internal 2", actor: { githubId: 1, login: "owner", now: BASE } })).flagged,
      true,
    );

    const report = await service.directory().experimentOutcomes({ now: NOW, nudgeStartsAt: NUDGE_STARTS });
    assert.equal(report.a1.arms.treatment.assigned, 0);
    assert.equal(report.a1.arms.control.assigned, 0);
    assert.equal(report.r1.arms.treatment.assigned, 0);
    assert.equal(report.r1.arms.control.assigned, 0);
  });
});

describe("versionAtLeast: the R1 version filter", () => {
  it("parses optional v and dotted numeric versions", () => {
    assert.deepEqual(parseVersion("v1.2.3"), { major: 1, minor: 2, patch: 3 });
    assert.deepEqual(parseVersion("0.79.0"), { major: 0, minor: 79, patch: 0 });
    assert.equal(parseVersion("1.2"), null);
    assert.equal(parseVersion("garbage"), null);
    assert.equal(parseVersion(null), null);
  });

  it("keeps unknown versions and excludes only versions below 0.79", () => {
    assert.equal(versionAtLeast(null, 79), true);
    assert.equal(versionAtLeast("garbage", 79), true);
    assert.equal(versionAtLeast("0.78.9", 79), false);
    assert.equal(versionAtLeast("0.79.0", 79), true);
    assert.equal(versionAtLeast("v0.79.0", 79), true);
    assert.equal(versionAtLeast("0.88.0", 79), true);
    assert.equal(versionAtLeast("1.0.0", 79), true);
  });
});

describe("GET /admin/experiments/outcomes", () => {
  it("returns fetchedAt, a1 and r1 with per-arm numbers for an admin", async () => {
    const service = await world();
    await admit(service, 301, BASE);
    await funnel(service, "a1:301", BASE, "a1_assigned", 301, { variant: "treatment" });
    await admit(service, 302, BASE);
    await funnel(service, "r1:302", BASE, "r1_assigned", 302, { arm: "control" });
    await funnel(service, "r1:302:shown", BASE + 60_000, "r1_shown", 302, { arm: "control" });

    const response = await service.request("GET", "/admin/experiments/outcomes", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as {
      fetchedAt: string;
      a1: { startsAt: string | null; arms: { treatment: { assigned: number }; control: { assigned: number } } };
      r1: { startsAt: string; arms: { treatment: { assigned: number; shown: number }; control: { assigned: number; shown: number } } };
    };
    assert.deepEqual(Object.keys(body).sort(), ["a1", "d1", "fetchedAt", "r1"]);
    assert.equal(body.fetchedAt, new Date(NOW).toISOString());
    assert.equal(body.a1.startsAt, new Date(NUDGE_STARTS).toISOString());
    assert.equal(body.r1.startsAt, "2026-12-10T03:18:25.000Z");
    assert.equal(body.a1.arms.treatment.assigned, 1);
    assert.equal(body.a1.arms.control.assigned, 0);
    assert.equal(body.r1.arms.control.assigned, 1);
    assert.equal(body.r1.arms.control.shown, 1);
    assert.equal(body.r1.arms.treatment.assigned, 0);
  });

  it("refuses a non-admin request", async () => {
    const service = await world({ OPEN_ADMISSION: "true" });
    const anonymous = await service.request("GET", "/admin/experiments/outcomes");
    assert.ok(anonymous.status === 401 || anonymous.status === 403, `anonymous status ${anonymous.status}`);
    const token = (await service.signIn({ id: 500, login: "notadmin" })).access_token;
    const bearer = await service.request("GET", "/admin/experiments/outcomes", { token });
    assert.ok(bearer.status === 401 || bearer.status === 403, `bearer status ${bearer.status}`);
  });
});

// Keep the exported constant referenced so a drift in its value fails here too.
assert.equal(R1_LINE_SHIPPED_AT, Date.UTC(2026, 11, 10, 3, 18, 25));
