import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, type Service } from "./harness.js";
import { policyOf } from "../src/queue.js";
import { readFreeConfig } from "../src/config.js";
import { PAID_ACCOUNT_BASE } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";

// After the harness: directory-object.js loads cloudflare:workers, which the harness resolves.
const { EMAIL_CAPPED_KINDS, isEmailCapped } = await import("../src/directory-object.js");

/**
 * ENG-704: the per-person email frequency cap. At most 2 user emails per rolling window (one
 * planned broadcast and one automatic lifecycle), paid accounts at most one broadcast per
 * fortnight, never two emails on the same UTC day. Exempt kinds are counted in nothing.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Monday 2 Nov 2026 12:00 UTC: weekStart is 2 Nov 00:00, the window starts 26 Oct 00:00. */
const MON = Date.parse("2026-11-02T12:00:00Z");
const TUE = MON + DAY;
const WED = MON + 2 * DAY;
const NEXT_MON = MON + 7 * DAY;
const FORTNIGHT_MON = MON + 14 * DAY;

async function service(): Promise<Service> {
  return createService({ OPEN_ADMISSION: "true" });
}

async function admit(s: Service, githubId: number, login: string, at = MON - 20 * DAY, email = `${login}@example.com`): Promise<void> {
  const result = await s.directory().admit({
    githubId,
    login,
    isAdmin: githubId === ADMIN_ID,
    inviteCode: undefined,
    clientDeviceId: null,
    accountTooNew: false,
    openAdmission: true,
    inviteOnly: false,
    maxActive: 500,
    policy: policyOf(readFreeConfig(s.env)),
    now: at,
  });
  assert.equal(result.ok, true);
  await s.directory().setEmail(githubId, email, false, at);
}

const claim = (s: Service, githubId: number, kind: string, period: string, now: number, extra: Record<string, unknown> = {}) =>
  s.directory().claimUserEmail({ githubId, kind: kind as never, period, now, adminIds: [], includeAdmins: false, ...extra });

const broadcast = (s: Service, githubId: number, id: string, now: number) =>
  s.directory().claimBroadcast({ githubId, id, now, adminIds: [], includeAdmins: false });

const finish = (s: Service, githubId: number, kind: string, period: string, now: number) =>
  s.directory().finishUserEmail({ githubId, kind: kind as never, period, ok: true, now });

describe("ENG-704: per-person email frequency cap", () => {
  it("lists the capped kinds and leaves exempt kinds out", () => {
    for (const kind of ["welcome", "welcome_basic", "welcome_starter", "welcome_starter_small", "welcome_trial", "didnt_start", "week_80", "trial_80", "gone_quiet", "weekly_reset", "plan_reset", "c1_low_cache", "broadcast"]) {
      assert.equal(isEmailCapped(kind), true, kind);
    }
    for (const kind of ["access_granted", "access_granted_trial", "claim", "welcome_paid", "plan_80", "plan_cap", "welcome_trial_card", "welcome_trial_nocard", "trial_card_80", "trial_converted", "welcome_free", "free_80", "free_100", "cancel_why", "tips_d0", "nudge_30", "free_tip", "code"]) {
      assert.equal(isEmailCapped(kind), false, kind);
    }
    assert.equal(EMAIL_CAPPED_KINDS.includes("broadcast"), true);
  });

  it("refuses a second lifecycle email when a broadcast went that week", async () => {
    const s = await service();
    await admit(s, 1001, "alice");
    assert.ok(await broadcast(s, 1001, "b1", MON));
    await finish(s, 1001, "broadcast", "b1", MON);
    // The lifecycle email is the second email of the week, so it is allowed.
    assert.ok(await claim(s, 1001, "didnt_start", "", TUE));
    await finish(s, 1001, "didnt_start", "", TUE);
    // A second lifecycle email in the same window is refused.
    assert.equal(await claim(s, 1001, "week_80", "w1", WED), undefined);
    assert.deepEqual(await s.directory().emailCapFacts(1001, WED), { plannedThisWeek: 1, automaticThisWeek: 1, plannedThisFortnight: 1 });
  });

  it("refuses a second broadcast when a lifecycle email went that week", async () => {
    const s = await service();
    await admit(s, 1002, "bob");
    assert.ok(await claim(s, 1002, "didnt_start", "", MON));
    await finish(s, 1002, "didnt_start", "", MON);
    // The broadcast is the second email of the week, so it is allowed.
    assert.ok(await broadcast(s, 1002, "b1", TUE));
    await finish(s, 1002, "broadcast", "b1", TUE);
    // A second broadcast in the same window is refused.
    assert.equal(await broadcast(s, 1002, "b2", WED), undefined);
    assert.deepEqual(await s.directory().emailCapFacts(1002, WED), { plannedThisWeek: 1, automaticThisWeek: 1, plannedThisFortnight: 1 });
  });

  it("refuses a second broadcast in the same week", async () => {
    const s = await service();
    await admit(s, 1003, "cara");
    assert.ok(await broadcast(s, 1003, "b1", MON));
    await finish(s, 1003, "broadcast", "b1", MON);
    assert.equal(await broadcast(s, 1003, "b2", TUE), undefined);
  });

  it("allows a broadcast next week after the window rolls", async () => {
    const s = await service();
    await admit(s, 1004, "dana");
    assert.ok(await broadcast(s, 1004, "b1", MON));
    await finish(s, 1004, "broadcast", "b1", MON);
    assert.equal(await broadcast(s, 1004, "b2", TUE), undefined);
    assert.ok(await broadcast(s, 1004, "b2", NEXT_MON));
  });

  it("gives a paid account a broadcast only every other week", async () => {
    const s = await service();
    const paid = PAID_ACCOUNT_BASE + 7;
    await admit(s, paid, "paid");
    assert.ok(await broadcast(s, paid, "b1", MON));
    await finish(s, paid, "broadcast", "b1", MON);
    // Next week the fortnight window still holds the first broadcast.
    assert.equal(await broadcast(s, paid, "b2", NEXT_MON), undefined);
    // Two weeks later the fortnight window has rolled past it.
    assert.ok(await broadcast(s, paid, "b2", FORTNIGHT_MON));
  });

  it("reports the fortnight window separately from the week", async () => {
    const s = await service();
    const paid = PAID_ACCOUNT_BASE + 11;
    await admit(s, paid, "ivan");
    assert.ok(await broadcast(s, paid, "b1", MON));
    await finish(s, paid, "broadcast", "b1", MON);
    assert.deepEqual(await s.directory().emailCapFacts(paid, NEXT_MON), { plannedThisWeek: 0, automaticThisWeek: 0, plannedThisFortnight: 1 });
    assert.deepEqual(await s.directory().emailCapFacts(paid, FORTNIGHT_MON), { plannedThisWeek: 0, automaticThisWeek: 0, plannedThisFortnight: 0 });
  });

  it("allows two exempt emails plus a broadcast in one week", async () => {
    const s = await service();
    await admit(s, 1006, "erin");
    assert.ok(await claim(s, 1006, "access_granted", "g1", MON));
    await finish(s, 1006, "access_granted", "g1", MON);
    assert.ok(await claim(s, 1006, "plan_80", "p1", MON));
    await finish(s, 1006, "plan_80", "p1", MON);
    assert.ok(await broadcast(s, 1006, "b1", TUE));
    assert.deepEqual(await s.directory().emailCapFacts(1006, TUE), { plannedThisWeek: 1, automaticThisWeek: 0, plannedThisFortnight: 1 });
  });

  it("refuses two capped emails on the same UTC day", async () => {
    const s = await service();
    await admit(s, 1007, "finn");
    assert.ok(await claim(s, 1007, "didnt_start", "", MON));
    await finish(s, 1007, "didnt_start", "", MON);
    assert.equal(await claim(s, 1007, "week_80", "w1", MON + HOUR), undefined);
    assert.equal(await broadcast(s, 1007, "b1", MON + 2 * HOUR), undefined);
  });

  it("leaves exempt kinds alone even when the person is at the cap", async () => {
    const s = await service();
    await admit(s, 1008, "gina");
    assert.ok(await broadcast(s, 1008, "b1", MON));
    await finish(s, 1008, "broadcast", "b1", MON);
    assert.ok(await claim(s, 1008, "didnt_start", "", TUE));
    await finish(s, 1008, "didnt_start", "", TUE);
    // At the 2-email cap, exempt kinds still go and are not counted.
    assert.ok(await claim(s, 1008, "access_granted", "g1", WED));
    await finish(s, 1008, "access_granted", "g1", WED);
    assert.ok(await claim(s, 1008, "plan_80", "p1", WED + HOUR));
    assert.deepEqual(await s.directory().emailCapFacts(1008, WED + HOUR), { plannedThisWeek: 1, automaticThisWeek: 1, plannedThisFortnight: 1 });
  });

  it("counts the ready audience already at the cap in a broadcast dry run", async () => {
    const s = await createService({ OPEN_ADMISSION: "true" }, { userEmail: true });
    await s.signIn({ id: ADMIN_ID, login: "owner" });
    await admit(s, 1020, "jules");
    await admit(s, 1021, "kate");
    assert.ok(await broadcast(s, 1020, "b1", MON));
    await finish(s, 1020, "broadcast", "b1", MON);
    assert.ok(await claim(s, 1020, "didnt_start", "", TUE));
    await finish(s, 1020, "didnt_start", "", TUE);
    s.clock.now = WED;
    const response = await s.request("POST", "/admin/emails/broadcast", {
      headers: { cookie: await adminCookie(s) },
      body: { subject: "a quick check-in", text: "hey,\n\nhow is dl going? reply to sina@directionallylocal.com or see https://dl.new/Docs.\n\nsina", audience: "all", dryRun: true, githubIds: [1020, 1021] },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { count: number; cappedThisWeek: number; cappedThisWeekKnown: boolean };
    assert.equal(body.count, 2);
    assert.equal(body.cappedThisWeek, 1);
    assert.equal(body.cappedThisWeekKnown, true);
  });

  it("a claim refused by the cap takes nothing from the day's email budget", async () => {
    const s = await service();
    await admit(s, 1011, "jo");
    await admit(s, 1012, "kim");
    assert.ok(await claim(s, 1011, "didnt_start", "", MON));
    await finish(s, 1011, "didnt_start", "", MON);
    const budget = { dailyMax: 1, transactionalReserve: 0, codesMax: 1, resendBulkMax: 1 };
    assert.equal(await claim(s, 1011, "week_80", "w1", TUE, { budget }), undefined, "refused by the weekly cap");
    assert.ok(await claim(s, 1012, "didnt_start", "", TUE, { budget }), "the refused claim left the day's one bulk slot free");
  });

  it("allowWhenCapped lets a capped lifecycle email through when asked", async () => {
    const s = await service();
    await admit(s, 1010, "hana");
    assert.ok(await claim(s, 1010, "didnt_start", "", MON));
    await finish(s, 1010, "didnt_start", "", MON);
    assert.equal(await claim(s, 1010, "week_80", "w1", TUE), undefined);
    assert.ok(await claim(s, 1010, "week_80", "w1", TUE, { allowWhenCapped: true }));
  });
});
