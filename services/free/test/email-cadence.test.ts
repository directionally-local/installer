import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, type Service } from "./harness.js";
import { policyOf } from "../src/queue.js";
import { readFreeConfig } from "../src/config.js";
import { PAID_ACCOUNT_BASE } from "../src/accounts.js";
import { adminCookie } from "./admin-web.js";

// After the harness: directory-object.js loads cloudflare:workers, which the harness resolves.
const { EMAIL_CAPPED_KINDS, EMAIL_EXEMPT_KINDS, EMAIL_FIRST_WEEK_KINDS, isEmailCapped, isEmailExempt } = await import("../src/directory-object.js");

/**
 * ENG-704: the per-person email frequency cap. At most one planned broadcast and one automatic
 * lifecycle email per rolling 7 days, paid accounts at most one broadcast per rolling fortnight,
 * never two non-exempt emails on the same UTC day. Exempt kinds are counted in nothing; the
 * welcome and day-0 kinds are exempt only in the first 7 days after sign-up.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Monday 2 Nov 2026 12:00 UTC. */
const MON = Date.parse("2026-11-02T12:00:00Z");
const TUE = MON + DAY;
const WED = MON + 2 * DAY;
const THU = MON + 3 * DAY;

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

const broadcast = (s: Service, githubId: number, id: string, now: number, extra: Record<string, unknown> = {}) =>
  s.directory().claimBroadcast({ githubId, id, now, adminIds: [], includeAdmins: false, ...extra });

const finish = (s: Service, githubId: number, kind: string, period: string, now: number) =>
  s.directory().finishUserEmail({ githubId, kind: kind as never, period, ok: true, now });

describe("ENG-704: per-person email frequency cap", () => {
  it("lists the capped, exempt and first-week kinds exactly", () => {
    assert.deepEqual([...EMAIL_CAPPED_KINDS], [
      "free_80",
      "free_100",
      "free_tip",
      "plan_80",
      "plan_cap",
      "trial_card_80",
      "c1_low_cache",
      "week_80",
      "trial_80",
      "weekly_reset",
      "plan_reset",
      "gone_quiet",
      "didnt_start",
      "nudge_d1",
      "broadcast",
    ]);
    assert.deepEqual([...EMAIL_EXEMPT_KINDS], ["welcome_paid", "trial_converted", "cancel_why", "access_granted", "access_granted_trial", "renewal_payment_failed", "renewal_downgrade_soon", "renewal_paid"]);
    assert.deepEqual([...EMAIL_FIRST_WEEK_KINDS], [
      "welcome",
      "welcome_basic",
      "welcome_starter",
      "welcome_starter_small",
      "welcome_trial",
      "welcome_trial_card",
      "welcome_trial_nocard",
      "welcome_free",
      "tips_d0",
      "nudge_30",
    ]);
    for (const kind of EMAIL_CAPPED_KINDS) assert.equal(isEmailCapped(kind), true, kind);
    for (const kind of [...EMAIL_EXEMPT_KINDS, ...EMAIL_FIRST_WEEK_KINDS]) assert.equal(isEmailCapped(kind), false, kind);
    for (const kind of EMAIL_EXEMPT_KINDS) assert.equal(isEmailExempt(kind, false), true, kind);
    for (const kind of EMAIL_FIRST_WEEK_KINDS) {
      assert.equal(isEmailExempt(kind, true), true, kind);
      assert.equal(isEmailExempt(kind, false), false, kind);
    }
    assert.equal(isEmailExempt("plan_80", true), false);
    assert.equal(isEmailExempt("free_80", true), false);
  });

  it("refuses free_80 on the same day as a broadcast, and allows it as the week's one automatic email the next day", async () => {
    const s = await service();
    await admit(s, 1001, "alice");
    assert.ok(await broadcast(s, 1001, "b1", MON));
    await finish(s, 1001, "broadcast", "b1", MON);
    assert.equal(await claim(s, 1001, "free_80", "w1", MON + HOUR), undefined, "same UTC day as the broadcast");
    assert.ok(await claim(s, 1001, "free_80", "w1", TUE), "the week's one automatic email");
    await finish(s, 1001, "free_80", "w1", TUE);
    assert.equal(await claim(s, 1001, "week_80", "w2", WED), undefined, "a second automatic email in the rolling week");
  });

  it("refuses a broadcast on the same day as a free_80, and allows it as the week's one broadcast the next day", async () => {
    const s = await service();
    await admit(s, 1002, "bob");
    assert.ok(await claim(s, 1002, "free_80", "w1", MON));
    await finish(s, 1002, "free_80", "w1", MON);
    assert.equal(await broadcast(s, 1002, "b1", MON + HOUR), undefined, "same UTC day as the free_80");
    assert.ok(await broadcast(s, 1002, "b1", TUE), "the week's one broadcast");
    await finish(s, 1002, "broadcast", "b1", TUE);
    assert.equal(await broadcast(s, 1002, "b2", WED), undefined, "a second broadcast in the rolling week");
  });

  it("refuses free_100 on the same UTC day as a broadcast and counts the skip", async () => {
    const s = await service();
    await admit(s, 1003, "cara");
    assert.ok(await broadcast(s, 1003, "b1", MON));
    await finish(s, 1003, "broadcast", "b1", MON);
    assert.equal(await claim(s, 1003, "free_100", "w1", MON + HOUR), undefined);
    assert.deepEqual(await s.directory().emailCapSkips(MON + HOUR), { free_100: 1 });
  });

  it("uses rolling 7-day windows for automatic emails", async () => {
    const s = await service();
    await admit(s, 1005, "erin");
    assert.ok(await claim(s, 1005, "didnt_start", "", MON));
    await finish(s, 1005, "didnt_start", "", MON);
    assert.equal(await claim(s, 1005, "week_80", "w1", MON + 6 * DAY), undefined, "still inside 7 days");
    assert.ok(await claim(s, 1005, "week_80", "w1", MON + 8 * DAY), "the window rolled past it");
  });

  it("uses rolling 7-day windows for broadcasts, and 14 days for paid", async () => {
    const s = await service();
    await admit(s, 1006, "finn");
    assert.ok(await broadcast(s, 1006, "b1", MON));
    await finish(s, 1006, "broadcast", "b1", MON);
    assert.equal(await broadcast(s, 1006, "b2", MON + 6 * DAY), undefined, "still inside 7 days");
    assert.ok(await broadcast(s, 1006, "b2", MON + 8 * DAY), "the weekly window rolled past it");

    await admit(s, 1007, "gail");
    assert.ok(await broadcast(s, 1007, "b1", MON, { paid: true }));
    await finish(s, 1007, "broadcast", "b1", MON);
    assert.equal(await broadcast(s, 1007, "b2", MON + 8 * DAY, { paid: true }), undefined, "paid: still inside the fortnight");
    assert.ok(await broadcast(s, 1007, "b2", MON + 15 * DAY, { paid: true }), "the fortnight window rolled past it");
  });

  it("gives a paying GitHub-id account the fortnight rule and a free web account only the weekly rule", async () => {
    const s = await service();
    await admit(s, 1008, "hank");
    assert.ok(await broadcast(s, 1008, "b1", MON, { paid: true }));
    await finish(s, 1008, "broadcast", "b1", MON);
    assert.equal(await broadcast(s, 1008, "b2", MON + 8 * DAY, { paid: true }), undefined, "paid GitHub-id account: fortnight");

    const web = PAID_ACCOUNT_BASE + 20;
    await admit(s, web, "web");
    assert.ok(await broadcast(s, web, "b1", MON, { paid: false }));
    await finish(s, web, "broadcast", "b1", MON);
    assert.ok(await broadcast(s, web, "b2", MON + 8 * DAY, { paid: false }), "free web account: weekly only");
  });

  it("exempts the welcome and day-0 tips in the first 7 days, without counting them or blocking the day", async () => {
    const s = await service();
    await admit(s, 1004, "dana", MON - 2 * DAY);
    assert.ok(await claim(s, 1004, "welcome", "once", MON));
    await finish(s, 1004, "welcome", "once", MON);
    assert.ok(await claim(s, 1004, "tips_d0", "", MON + HOUR));
    await finish(s, 1004, "tips_d0", "", MON + HOUR);
    assert.deepEqual(await s.directory().emailCapFacts(1004, MON + HOUR), { plannedThisWeek: 0, automaticThisWeek: 0, plannedThisFortnight: 0 });
    assert.ok(await claim(s, 1004, "free_80", "w1", MON + 2 * HOUR), "welcome and tips_d0 count for nothing, the same-day rule included");
    await finish(s, 1004, "free_80", "w1", MON + 2 * HOUR);
    assert.equal(await claim(s, 1004, "week_80", "w2", WED), undefined, "one automatic email in the rolling week is the cap");
  });

  it("still sends exempt kinds at the cap and does not count them; plan_80 is capped now", async () => {
    const s = await service();
    await admit(s, 1009, "gina");
    assert.ok(await broadcast(s, 1009, "b1", MON));
    await finish(s, 1009, "broadcast", "b1", MON);
    assert.ok(await claim(s, 1009, "free_80", "w1", TUE));
    await finish(s, 1009, "free_80", "w1", TUE);
    // At the cap (one broadcast + one automatic in the rolling week), exempt kinds still go.
    for (const [kind, period] of [
      ["access_granted", "g1"],
      ["welcome_paid", "p1"],
      ["trial_converted", "t1"],
      ["cancel_why", "c1"],
    ] as const) {
      assert.ok(await claim(s, 1009, kind, period, WED), kind);
      await finish(s, 1009, kind, period, WED);
    }
    assert.deepEqual(await s.directory().emailCapFacts(1009, WED), { plannedThisWeek: 1, automaticThisWeek: 1, plannedThisFortnight: 1 });
    // plan_80 is capped now: refused at the cap on a fresh day.
    assert.equal(await claim(s, 1009, "plan_80", "p80", THU), undefined);
    assert.equal((await s.directory().emailCapSkips(THU)).plan_80, 1);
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
    const body = (await response.json()) as { count: number; cappedThisWeek: number; calendarUrl: string };
    assert.equal(body.count, 2);
    assert.equal(body.cappedThisWeek, 1);
    assert.equal(body.calendarUrl, "https://spacesheep.dev/@sina/email-calendar");
  });

  it("refused claims do not consume the day's email budget", async () => {
    const s = await service();
    await admit(s, 1011, "jo");
    await admit(s, 1012, "kim");
    await admit(s, 1013, "lee");
    assert.ok(await claim(s, 1011, "didnt_start", "", MON));
    await finish(s, 1011, "didnt_start", "", MON);
    assert.ok(await broadcast(s, 1013, "b1", MON));
    await finish(s, 1013, "broadcast", "b1", MON);
    const budget = { dailyMax: 1, transactionalReserve: 0, codesMax: 1, resendBulkMax: 1 };
    assert.equal(await claim(s, 1011, "week_80", "w1", TUE, { budget }), undefined, "refused by the weekly cap");
    assert.equal(
      await s.directory().claimBroadcast({ githubId: 1013, id: "b2", now: TUE, adminIds: [], includeAdmins: false, budget, budgetClass: "bulk" }),
      undefined,
      "refused by the weekly broadcast cap",
    );
    assert.ok(await claim(s, 1012, "didnt_start", "", TUE, { budget }), "the refused claims left the day's one bulk slot free");
  });

  it("shows today's refused sends by kind on the admin email log", async () => {
    const s = await createService({ OPEN_ADMISSION: "true" }, { userEmail: true });
    await s.signIn({ id: ADMIN_ID, login: "owner" });
    await admit(s, 1030, "mara");
    s.clock.now = MON;
    assert.ok(await broadcast(s, 1030, "b1", MON));
    await finish(s, 1030, "broadcast", "b1", MON);
    assert.equal(await claim(s, 1030, "free_100", "w1", MON + HOUR), undefined);
    s.clock.now = MON + HOUR;
    const response = await s.request("GET", "/admin/emails/log", { headers: { cookie: await adminCookie(s) } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { entries: unknown[]; capSkips: Record<string, number> };
    assert.deepEqual(body.capSkips, { free_100: 1 });
  });

  it("ENG-712: a Free notice on Sunday UTC blocks a different Free notice on Monday UTC across the week reset", async () => {
    // The ENG-704 rolling 7-day automatic cap is by person, not by kind, so free_80 -> free_tip
    // (and free_tip -> free_100) cannot repeat across the Monday reset; the per-kind cooldown
    // is not the only guard.
    const s = await service();
    const sunday = MON + 6 * DAY + 11 * HOUR; // Sunday 23:00 UTC, last hour of the week
    const nextMonday = sunday + 1.5 * HOUR; // Monday 00:30 UTC, new week (different period)
    await admit(s, 1040, "sunday");
    assert.ok(await claim(s, 1040, "free_80", "w1", sunday));
    await finish(s, 1040, "free_80", "w1", sunday);
    assert.equal(await claim(s, 1040, "free_tip", "w2", nextMonday), undefined, "a different kind is still the week's one automatic email");
    assert.equal((await s.directory().emailCapFacts(1040, nextMonday)).automaticThisWeek, 1);
    // The same holds for free_tip -> free_100, and the slot frees up after 7 rolling days.
    const s2 = await service();
    await admit(s2, 1041, "tipper");
    assert.ok(await claim(s2, 1041, "free_tip", "w1", sunday));
    await finish(s2, 1041, "free_tip", "w1", sunday);
    assert.equal(await claim(s2, 1041, "free_100", "w2", nextMonday), undefined);
    assert.ok(await claim(s2, 1041, "free_100", "w2", nextMonday + 7 * DAY + HOUR), "after the rolling 7 days");
  });

  it("allowWhenCapped lets a capped lifecycle email through when asked", async () => {
    const s = await service();
    await admit(s, 1010, "hana");
    assert.ok(await claim(s, 1010, "didnt_start", "", MON));
    await finish(s, 1010, "didnt_start", "", MON);
    assert.equal(await claim(s, 1010, "week_80", "w1", TUE), undefined);
    assert.ok(await claim(s, 1010, "week_80", "w1", TUE, { allowWhenCapped: true }));
  });

  it("waiveCap true skips the same-day and weekly broadcast caps for one broadcast", async () => {
    const s = await service();
    await admit(s, 1050, "waive-weekly");
    assert.ok(await broadcast(s, 1050, "b1", MON));
    await finish(s, 1050, "broadcast", "b1", MON);
    assert.ok(await broadcast(s, 1050, "b2", WED, { waiveCap: true }), "a broadcast 2 days after the last one");
    assert.equal((await s.directory().emailCapSkips(WED)).broadcast ?? 0, 0, "no broadcast cap skip recorded");

    await admit(s, 1051, "waive-same-day");
    assert.ok(await claim(s, 1051, "didnt_start", "", TUE));
    await finish(s, 1051, "didnt_start", "", TUE);
    assert.ok(await broadcast(s, 1051, "b1", TUE, { waiveCap: true }), "same day as a counted email");
    assert.equal((await s.directory().emailCapSkips(TUE)).broadcast ?? 0, 0, "no broadcast cap skip recorded");
  });

  it("waiveCap false or absent still refuses the same-day and weekly broadcast caps and records the skip", async () => {
    const s = await service();
    await admit(s, 1052, "no-waive-weekly");
    assert.ok(await broadcast(s, 1052, "b1", MON));
    await finish(s, 1052, "broadcast", "b1", MON);
    assert.equal(await broadcast(s, 1052, "b2", WED, { waiveCap: false }), undefined, "weekly cap with waiveCap false");
    assert.equal((await s.directory().emailCapSkips(WED)).broadcast, 1);

    await admit(s, 1053, "no-waive-same-day");
    assert.ok(await claim(s, 1053, "didnt_start", "", TUE));
    await finish(s, 1053, "didnt_start", "", TUE);
    assert.equal(await broadcast(s, 1053, "b1", TUE), undefined, "same-day cap without waiveCap");
    assert.equal((await s.directory().emailCapSkips(TUE)).broadcast, 1);
  });

  it("waiveCap true still applies the day's email budget", async () => {
    const s = await service();
    await admit(s, 1054, "budget-waive");
    const budget = { dailyMax: 0, transactionalReserve: 0, codesMax: 0, resendBulkMax: 0 };
    assert.equal(await broadcast(s, 1054, "b1", MON, { waiveCap: true, budget, budgetClass: "bulk" }), undefined, "no bulk room");
    assert.ok(await broadcast(s, 1054, "b1", MON, { waiveCap: true, budgetClass: "bulk" }), "with room the same claim goes");
  });

  it("waiveCap true still dedupes the same broadcast id", async () => {
    const s = await service();
    await admit(s, 1055, "dedupe-waive");
    assert.ok(await broadcast(s, 1055, "b1", MON, { waiveCap: true }));
    await finish(s, 1055, "broadcast", "b1", MON);
    assert.equal(await broadcast(s, 1055, "b1", MON + HOUR, { waiveCap: true }), undefined, "the same broadcast id is not sent twice");
  });

  it("waiveCap true includes emailed-today people in the dry run and still reports the cap", async () => {
    const s = await createService({ OPEN_ADMISSION: "true" }, { userEmail: true });
    await s.signIn({ id: ADMIN_ID, login: "owner" });
    await admit(s, 1060, "capped");
    await admit(s, 1061, "today");
    assert.ok(await broadcast(s, 1060, "b1", MON));
    await finish(s, 1060, "broadcast", "b1", MON);
    assert.ok(await claim(s, 1060, "didnt_start", "", TUE));
    await finish(s, 1060, "didnt_start", "", TUE);
    assert.ok(await claim(s, 1061, "didnt_start", "", WED));
    await finish(s, 1061, "didnt_start", "", WED);
    s.clock.now = WED;
    const cookie = await adminCookie(s);
    const body = {
      subject: "a quick check-in",
      text: "hey,\n\nhow is dl going? reply to sina@directionallylocal.com or see https://dl.new/Docs.\n\nsina",
      audience: "all",
      dryRun: true,
      githubIds: [1060, 1061],
    };
    const waived = await s.request("POST", "/admin/emails/broadcast", { headers: { cookie }, body: { ...body, waiveCap: true } });
    assert.equal(waived.status, 200);
    const wb = (await waived.json()) as { count: number; waitingForTomorrow: number; cappedThisWeek: number; waiveCap: boolean };
    assert.equal(wb.waiveCap, true);
    assert.equal(wb.waitingForTomorrow, 0);
    assert.equal(wb.count, 2, "includes the person who already had a counted email today");
    assert.equal(wb.cappedThisWeek, 1, "still reports the capped person");
    const plain = await s.request("POST", "/admin/emails/broadcast", { headers: { cookie }, body });
    assert.equal(plain.status, 200);
    const pb = (await plain.json()) as { count: number; waitingForTomorrow: number; cappedThisWeek: number; waiveCap: boolean };
    assert.equal(pb.waiveCap, false);
    assert.equal(pb.count, 1, "excludes the emailed-today person");
    assert.equal(pb.waitingForTomorrow, 1);
  });
});
