import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, createService, MODEL, NOW, type Service } from "./harness.js";

/**
 * ENG-892: GET /admin/metrics headline numbers are external-only (admins and internal service
 * accounts left out), with *InclInternal siblings, and retentionCuts splits retention by plan,
 * sign-up source and first agent.
 */

const DAY = 86_400_000;
const MON = Date.parse("2026-10-26T00:00:00.000Z");
const FROM = "2026-10-26";
const TO = "2026-11-03";

type Db = { prepare(sql: string): { run(...args: unknown[]): unknown } };
const db = (service: Service): Db => (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: Db } }).state.db;

async function world() {
  const service = await createService();
  const directory = service.directory();
  const adminCookie = await adminSignIn(service.request);
  const admit = (githubId: number, at: number, isAdmin = false, extra: { signupCampaign?: { source: string; medium: string; campaign: string; ref: string } } = {}) =>
    directory.admit({ githubId, login: `p${githubId}`, isAdmin, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: at, ...extra });
  const record = (githubId: number, at: number, isAdmin = false, agent?: string) =>
    directory.recordRequest({ githubId, isAdmin, at, model: MODEL, promptTokens: 100, completionTokens: 10, cachedTokens: 0, chargedTokens: 110, costUsd: 0.001, status: "ok", latencyMs: 100, ...(agent ? { agent } : {}) });
  const metrics = async (): Promise<any> => {
    const response = await service.request("GET", `/admin/metrics?from=${FROM}&to=${TO}`, { headers: { cookie: adminCookie } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  return { service, directory, adminCookie, admit, record, metrics };
}

describe("ENG-892 metrics hygiene", () => {
  it("excludes admins and internal accounts from the headline and keeps *InclInternal siblings", async () => {
    const { directory, admit, record, metrics } = await world();
    await admit(ADMIN_ID, MON, true);
    const internal = await directory.ensureInternalAccount({ name: "svc", actor: { githubId: ADMIN_ID, login: "owner", now: MON } });
    await admit(10, MON + 1000);
    await admit(11, MON + DAY + 1000);
    await admit(12, MON + 7 * DAY + 1000);
    await record(10, MON + 3600_000);
    await record(10, MON + 7 * DAY + 3600_000);
    await record(11, MON + DAY + 60_000);
    await record(12, MON + 8 * DAY);
    await record(ADMIN_ID, MON + 3600_000, true);
    await record(internal.account, MON + 3600_000, true);

    const data = await metrics();
    const monday = data.daily[0];
    assert.equal(monday.date, "2026-10-26");
    assert.equal(monday.activePeople, 1, "only person 10 is external and active on Monday");
    assert.equal(monday.newSignups, 1, "only person 10 is an external sign-up on Monday");
    assert.equal(monday.activePeopleInclInternal, 3, "10, the admin and the internal account");
    assert.equal(monday.newSignupsInclInternal, 3, "10, the admin and the internal account");
    assert.equal(data.daily[1].activePeople, 1);
    assert.equal(data.daily[1].newSignups, 1);
    assert.equal(data.daily[7].activePeople, 1);
    assert.equal(data.daily[7].newSignups, 1);

    assert.deepEqual(data.weeklyActive, [
      { weekStart: "2026-10-26", activePeople: 2, activePeopleNotBlocked: 2, activePeopleInclInternal: 4, activePeopleInclInternalNotBlocked: 4 },
      { weekStart: "2026-11-02", activePeople: 2, activePeopleNotBlocked: 2, activePeopleInclInternal: 2, activePeopleInclInternalNotBlocked: 2 },
    ]);

    const [october, november] = data.retention;
    assert.equal(october.signupWeek, "2026-10-26");
    assert.equal(october.size, 2, "10 and 11 only");
    assert.deepEqual(october.weeks.map((week: any) => week.active), [2, 1]);
    assert.equal(october.weeks[1].rate, 0.5);
    assert.equal(november.size, 1);
    assert.deepEqual(november.weeks.map((week: any) => week.active), [1]);
    assert.deepEqual(data.retentionNotBlocked, data.retention);

    const [octoberIncl, novemberIncl] = data.retentionInclInternal;
    assert.equal(octoberIncl.size, 4, "10, 11, the admin and the internal account");
    assert.deepEqual(octoberIncl.weeks.map((week: any) => week.active), [4, 1]);
    assert.equal(octoberIncl.weeks[1].rate, 0.25);
    assert.equal(novemberIncl.size, 1);
    assert.deepEqual(data.retentionInclInternalNotBlocked, data.retentionInclInternal);
    assert.deepEqual(data.retentionCuts.byPlanNotBlocked, data.retentionCuts.byPlan, "no blocked accounts in this fixture");
    assert.deepEqual(data.retentionCuts.bySourceNotBlocked, data.retentionCuts.bySource);
    assert.deepEqual(data.retentionCuts.byFirstAgentNotBlocked, data.retentionCuts.byFirstAgent);
  });

  it("retentionCuts.byPlan splits paid and free sign-ups", async () => {
    const { directory, admit, record, metrics } = await world();
    await admit(20, MON + 1000);
    await admit(21, MON + 2000);
    await admit(22, MON + 3000);
    await admit(23, MON + 4000);
    await admit(24, MON + 5000);
    await admit(25, MON + 6000);
    await admit(26, MON + 7 * DAY + 1000);
    // Paid: 21 has an active subscription, 22 paid a pro invoice. Free: 20 pays nothing, 23 only a
    // zero-amount record, 24 a canceled subscription with no payment (a card trial that never
    // paid), 25 a top-up alone.
    await directory.mirrorSubscription({ githubId: 21, state: "active", periodEnd: null, eventAt: MON + 2000 });
    await directory.mirrorSubscription({ githubId: 24, state: "canceled", periodEnd: null, eventAt: MON + 5000 });
    await directory.recordPayment({ id: "pay-22", githubId: 22, kind: "pro", amountCents: 1900, at: MON + 3000 });
    await directory.recordPayment({ id: "pay-25", githubId: 25, kind: "topup", amountCents: 500, at: MON + 6000 });
    await directory.recordPayment({ id: "pay-23", githubId: 23, kind: "topup", amountCents: 0, at: MON + 4000 });
    await record(20, MON + 3600_000);
    await record(20, MON + 7 * DAY + 3600_000);
    await record(21, MON + 3600_000);
    await record(22, MON + 3600_000);
    await record(22, MON + 7 * DAY + 3600_000);
    await record(24, MON + 3600_000);
    await record(25, MON + 3600_000);
    await record(26, MON + 7 * DAY + 3600_000);

    const data = await metrics();
    assert.deepEqual(data.retentionCuts.window, { from: FROM, to: TO });
    assert.deepEqual(data.retentionCuts.byPlan, [
      {
        key: "free",
        signupWeek: "2026-10-26",
        size: 4,
        weeks: [
          { offset: 0, active: 3, rate: 0.75 },
          { offset: 1, active: 1, rate: 0.25 },
        ],
      },
      {
        key: "paid",
        signupWeek: "2026-10-26",
        size: 2,
        weeks: [
          { offset: 0, active: 2, rate: 1 },
          { offset: 1, active: 1, rate: 0.5 },
        ],
      },
      {
        key: "free",
        signupWeek: "2026-11-02",
        size: 1,
        weeks: [{ offset: 0, active: 1, rate: 1 }],
      },
    ]);
  });

  it("retentionCuts.byPlan keeps a payer who later canceled in paid", async () => {
    const { directory, admit, record, metrics } = await world();
    await admit(27, MON + 1000);
    await admit(28, MON + 2000);
    // 27 paid a plan invoice, then the subscription canceled (state line from the Stripe mirror).
    await directory.recordPayment({ id: "pay-27", githubId: 27, kind: "pro", amountCents: 700, at: MON + 1500 });
    await directory.mirrorSubscription({ githubId: 27, state: "canceled", periodEnd: null, eventAt: MON + 9000 });
    // 28 is past due: still a paying plan.
    await directory.mirrorSubscription({ githubId: 28, state: "past_due", periodEnd: null, eventAt: MON + 2500 });
    await record(27, MON + 3600_000);
    await record(28, MON + 3600_000);

    const data = await metrics();
    assert.deepEqual(data.retentionCuts.byPlan.map((row: any) => [row.key, row.size]), [["paid", 2]]);
  });

  it("retentionCuts.bySource uses signup_source, with null as unknown", async () => {
    const { service, admit, record, metrics } = await world();
    await admit(30, MON + 1000, false, { signupCampaign: { source: "producthunt", medium: "social", campaign: "launch", ref: "" } });
    await admit(31, MON + 2000);
    await admit(32, MON + 3000);
    await admit(33, MON + 4000);
    db(service).prepare("UPDATE people SET signup_source = 'direct', signup_campaign = NULL WHERE github_id = ?").run(32);
    db(service).prepare("UPDATE people SET signup_source = 'producthunt', signup_campaign = 'launch' WHERE github_id = ?").run(33);
    await record(30, MON + 3600_000);
    await record(30, MON + 7 * DAY + 3600_000);
    await record(31, MON + 3600_000);
    await record(32, MON + 3600_000);
    await record(32, MON + 7 * DAY + 3600_000);
    await record(33, MON + 3600_000);

    const data = await metrics();
    assert.deepEqual(data.retentionCuts.bySource, [
      {
        key: "producthunt",
        signupWeek: "2026-10-26",
        size: 2,
        weeks: [
          { offset: 0, active: 2, rate: 1 },
          { offset: 1, active: 1, rate: 0.5 },
        ],
      },
      {
        key: "direct",
        signupWeek: "2026-10-26",
        size: 1,
        weeks: [
          { offset: 0, active: 1, rate: 1 },
          { offset: 1, active: 1, rate: 1 },
        ],
      },
      {
        key: "unknown",
        signupWeek: "2026-10-26",
        size: 1,
        weeks: [
          { offset: 0, active: 1, rate: 1 },
          { offset: 1, active: 0, rate: 0 },
        ],
      },
    ]);
  });

  it("retentionCuts.byFirstAgent uses the first request's tool, then the first pick, then unknown", async () => {
    const { directory, admit, record, metrics } = await world();
    await admit(40, MON + 1000);
    await admit(41, MON + 2000);
    await admit(42, MON + 3000);
    await record(40, MON + 3600_000, false, "claude-code");
    await directory.recordAgentPick({ githubId: 41, pick: { agent: "opencode", firstRun: true }, now: MON + 5000 });
    await directory.recordEvents(41, [{ id: "e41", type: "session.end", sessionId: "s41", at: MON + 3600_000, props: {} }], NOW);
    await directory.recordEvents(42, [{ id: "e42", type: "session.end", sessionId: "s42", at: MON + 3600_000, props: {} }], NOW);

    const data = await metrics();
    assert.deepEqual(data.retentionCuts.byFirstAgent, [
      {
        key: "claude-code",
        signupWeek: "2026-10-26",
        size: 1,
        weeks: [
          { offset: 0, active: 1, rate: 1 },
          { offset: 1, active: 0, rate: 0 },
        ],
      },
      {
        key: "opencode",
        signupWeek: "2026-10-26",
        size: 1,
        weeks: [
          { offset: 0, active: 1, rate: 1 },
          { offset: 1, active: 0, rate: 0 },
        ],
      },
      {
        key: "unknown",
        signupWeek: "2026-10-26",
        size: 1,
        weeks: [
          { offset: 0, active: 1, rate: 1 },
          { offset: 1, active: 0, rate: 0 },
        ],
      },
    ]);
  });

  it("keeps blocked accounts in retentionCuts", async () => {
    const { service, directory, adminCookie, admit, metrics } = await world();
    await admit(50, MON + 1000);
    await admit(51, MON + 2000);
    await directory.recordEvents(50, [{ id: "e50", type: "session.end", sessionId: "s50", at: MON + 3600_000, props: {} }], NOW);
    await directory.recordEvents(51, [{ id: "e51", type: "session.end", sessionId: "s51", at: MON + 3600_000, props: {} }], NOW);
    assert.equal((await service.request("POST", "/admin/people/50/block", { headers: { cookie: adminCookie } })).status, 200);

    const data = await metrics();
    assert.equal(data.retention[0].size, 2, "the headline retention keeps blocked accounts");
    assert.equal(data.retentionNotBlocked[0].size, 1);
    assert.deepEqual(data.retentionCuts.byPlan, [
      {
        key: "free",
        signupWeek: "2026-10-26",
        size: 2,
        weeks: [
          { offset: 0, active: 2, rate: 1 },
          { offset: 1, active: 0, rate: 0 },
        ],
      },
    ]);
    assert.deepEqual(data.retentionCuts.byPlanNotBlocked, [
      {
        key: "free",
        signupWeek: "2026-10-26",
        size: 1,
        weeks: [
          { offset: 0, active: 1, rate: 1 },
          { offset: 1, active: 0, rate: 0 },
        ],
      },
    ]);
    assert.equal(data.retentionCuts.bySource[0].size, 2);
    assert.equal(data.retentionCuts.bySourceNotBlocked[0].size, 1);
    assert.equal(data.retentionCuts.byFirstAgent[0].size, 2);
    assert.equal(data.retentionCuts.byFirstAgentNotBlocked[0].size, 1);
  });

  it("folds more than 12 keys into other, never folding unknown/direct/paid/free", async () => {
    const { service, admit, record, metrics } = await world();
    for (let i = 0; i < 13; i++) {
      const githubId = 60 + i;
      await admit(githubId, MON + (i + 1) * 1000);
      db(service).prepare("UPDATE people SET signup_source = ? WHERE github_id = ?").run(`a${String(i + 1).padStart(2, "0")}`, githubId);
    }
    await admit(73, MON + 14_000);
    db(service).prepare("UPDATE people SET signup_source = 'unknown' WHERE github_id = ?").run(73);
    // The three folded keys (a11, a12, a13) are active in week 1, so "other" keeps their activity.
    await record(70, MON + 3600_000);
    await record(71, MON + 3600_000);
    await record(72, MON + 3600_000);

    const data = await metrics();
    const rows = data.retentionCuts.bySource;
    assert.equal(rows.length, 12, "top 10 + protected unknown + other");
    assert.deepEqual(rows.map((row: any) => row.key), ["other", "a01", "a02", "a03", "a04", "a05", "a06", "a07", "a08", "a09", "a10", "unknown"]);
    assert.equal(rows[0].size, 3);
    assert.deepEqual(rows[0].weeks.map((week: any) => week.active), [3, 0]);
    assert.equal(rows.find((row: any) => row.key === "unknown").size, 1);
  });
});
