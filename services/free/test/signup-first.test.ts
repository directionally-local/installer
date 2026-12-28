import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, finishGitHub, MODEL, NOW, type GitHubUserFixture, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { FREE_PLAN_DEFAULTS } from "../src/free-plan.js";
import { TEST_PKCE_QUERY } from "./paid-fixtures.js";

/**
 * ENG-88, the storage half: per sign-up, when the first request happened (`people.first_request_at`)
 * and where the sign-up came from (`signup_source`, `signup_campaign`), read back per sign-up
 * week by GET /admin/metrics (`usage.signupFirst`).
 */

const DAY = 86_400_000;
const MON = Date.parse("2026-10-26T00:00:00.000Z");
const PAGE = "https://dl.new/start";
const STATE = "page-state-0123456789abcdef";

/** /web/signin (with the link's utm tags) → GitHub → the callback and the details step. */
async function webSignIn(service: Service, user: GitHubUserFixture, query = ""): Promise<Response> {
  const start = await service.request("GET", `/web/signin?return=${encodeURIComponent(PAGE)}&state=${STATE}${query}${TEST_PKCE_QUERY}`);
  assert.equal(start.status, 302, await start.clone().text());
  const location = new URL(start.headers.get("location")!);
  const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const done = await finishGitHub(service.request, user, location.searchParams.get("state")!, cookie);
  const page = done.page;
  if (!page.includes('action="/device/details"')) return new Response(page, { status: done.status });
  const ticket = /name="ticket" value="([^"]+)"/.exec(page)![1]!;
  const prefilled = /name="email"[^>]*value="([^"]*)"/.exec(page)?.[1] || "someone@example.com";
  return service.request("POST", "/device/details", { form: { ticket, email: prefilled } });
}

const person = async (service: Service, githubId: number) => (await service.directory().getPerson(githubId)) as unknown as { admitted_at: number; first_request_at: number | null; signup_source: string | null; signup_campaign: string | null };

const record = (service: Service, githubId: number, at: number, agent?: string) =>
  service.directory().recordRequest({ githubId, isAdmin: false, at, model: MODEL, promptTokens: 100, completionTokens: 10, cachedTokens: 0, chargedTokens: 110, costUsd: 0.001, status: "ok", latencyMs: 100, ...(agent ? { agent } : {}) });

async function metrics(service: Service, from: string, to: string): Promise<any> {
  const token = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
  const response = await service.request("GET", `/admin/metrics?from=${from}&to=${to}`, { headers: { cookie: await adminCookie(service) } });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

describe("ENG-88 storage: first request time", () => {
  it("is written once, with the funnel row, and never on a later request", async () => {
    const service = await createService();
    await service.directory().admit({ githubId: 10, login: "p10", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: MON });
    await record(service, 10, MON + 3_600_000, "claude-code");
    assert.equal((await person(service, 10)).first_request_at, MON + 3_600_000);
    await record(service, 10, MON + 7_200_000, "autopilot");
    assert.equal((await person(service, 10)).first_request_at, MON + 3_600_000, "the first request's time stays");
  });

  it("backfills from the first_request funnel row for accounts that signed up before the column", async () => {
    const service = await createService();
    const directory = service.directory();
    await directory.admit({ githubId: 11, login: "p11", isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: MON });
    await record(service, 11, MON + 60_000);
    // Simulate the column arriving after the request: its value is taken from the funnel row.
    const sql = (service.namespaces.DIRECTORY!.instances.get("directory") as { state: { db: { prepare(q: string): { run(...a: unknown[]): unknown } } } }).state.db;
    sql.prepare("UPDATE people SET first_request_at = NULL").run();
    await directory.getPerson(11);
    // The migration runs on the Directory's next start; re-create the service over the same storage is
    // not possible in the harness, so the statement is run as the constructor does.
    sql.prepare("UPDATE people SET first_request_at = (SELECT MIN(f.at) FROM funnel_events f WHERE f.event = 'first_request' AND f.account = people.github_id) WHERE first_request_at IS NULL AND EXISTS (SELECT 1 FROM funnel_events f WHERE f.event = 'first_request' AND f.account = people.github_id)").run();
    assert.equal((await person(service, 11)).first_request_at, MON + 60_000);
  });
});

describe("ENG-88 storage: where a sign-up came from", () => {
  it("keeps a dl.new sign-up link's first-touch tags on the new account", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const response = await webSignIn(service, { id: 501, login: "webby" }, "&utm_source=producthunt&utm_medium=social&utm_campaign=launch");
    assert.ok(response.status === 303 || response.status === 200, String(response.status));
    const row = await person(service, 501);
    assert.equal(row.signup_source, "producthunt");
    assert.equal(row.signup_campaign, "launch");
  });

  it("leaves both NULL for a sign-in with no tags (a CLI sign-in, a paid checkout)", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    await service.signIn({ id: 502, login: "cliuser" });
    const row = await person(service, 502);
    assert.equal(row.signup_source, null);
    assert.equal(row.signup_campaign, null);
  });

  it("never replaces a first touch with a later sign-in's tags", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    await webSignIn(service, { id: 503, login: "firsty" }, "&utm_source=producthunt&utm_campaign=launch");
    await service.signIn({ id: 503, login: "firsty" });
    await webSignIn(service, { id: 503, login: "firsty" }, "&utm_source=twitter&utm_campaign=ph");
    const row = await person(service, 503);
    assert.equal(row.signup_source, "producthunt");
    assert.equal(row.signup_campaign, "launch");
  });
});

describe("ENG-88 read: usage.signupFirst", () => {
  async function fixture(): Promise<Service> {
    const service = await createService();
    const directory = service.directory();
    const admit = (githubId: number, at: number) =>
      directory.admit({ githubId, login: `p${githubId}`, isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: at });
    await admit(10, MON + 1000);
    await admit(11, MON + 2000);
    await admit(12, MON + 3000);
    await admit(13, MON + 4000);
    // 10: first request 3 h in, from the funnel (claude-code). 11: only a pick (opencode).
    // 12: a first request 30 min in (autopilot). 13: nothing.
    await record(service, 10, MON + 3 * 3_600_000 + 1000, "claude-code");
    await record(service, 12, MON + 1_800_000 + 3000, "autopilot");
    await directory.recordAgentPick({ githubId: 11, pick: { agent: "opencode", firstRun: true }, now: MON + 5000 });
    return service;
  }

  it("reports per sign-up week: who made a request, the median time, the agent and its source", async () => {
    const service = await fixture();
    const data = await metrics(service, "2026-10-26", "2026-10-26");
    assert.equal(data.signupFirst.length, 1);
    const week = data.signupFirst[0];
    assert.equal(week.signupWeek, "2026-10-26");
    assert.equal(week.signedUp, 4);
    assert.equal(week.firstRequest, 2, "10 and 12 made a request");
    assert.equal(week.withFirstRequestAt, 2, "both times are stored");
    assert.equal(week.medianMinutesToFirstRequest, 105, "median of ~180 and ~30 minutes");
    assert.deepEqual(week.firstAgent, [
      { agent: "autopilot", people: 1 },
      { agent: "claude-code", people: 1 },
      { agent: "opencode", people: 1 },
      { agent: "unknown", people: 1 },
    ]);
    assert.deepEqual(week.firstAgentFrom, { funnel: 2, pick: 1, unknown: 1 });
    assert.deepEqual(week.source, [{ source: "unknown", people: 4 }], "no tags: NULL is shown as unknown, never dropped");
    assert.deepEqual(week.campaign, [{ campaign: "unknown", people: 4 }]);
  });

  it("splits weeks and keeps the tag counts", async () => {
    // Two earlier weeks, so the admin sign-in the metrics call needs (today) is outside the window.
    const service = await createService();
    const directory = service.directory();
    const campaign = (source: string, campaign: string) => ({ source, medium: "social", campaign, ref: "" });
    const admit = (githubId: number, at: number, tags?: { source: string; medium: string; campaign: string; ref: string }) =>
      directory.admit({ githubId, login: `p${githubId}`, isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: at, ...(tags ? { signupCampaign: tags } : {}) });
    await admit(30, MON - 7 * DAY + 1000, campaign("producthunt", "launch"));
    await admit(31, MON - 7 * DAY + 2000, campaign("producthunt", "launch"));
    await admit(32, MON - 7 * DAY + 3000);
    await admit(40, MON + 1000);
    await admit(41, MON + 2000);
    const data = await metrics(service, "2026-10-19", "2026-10-31");
    const [first, second] = data.signupFirst;
    assert.equal(first.signupWeek, "2026-10-19");
    assert.equal(first.signedUp, 3);
    assert.equal(first.firstRequest, 0);
    assert.equal(first.medianMinutesToFirstRequest, null);
    assert.deepEqual(first.source, [
      { source: "producthunt", people: 2 },
      { source: "unknown", people: 1 },
    ]);
    assert.deepEqual(first.campaign, [
      { campaign: "launch", people: 2 },
      { campaign: "unknown", people: 1 },
    ]);
    assert.equal(second.signupWeek, "2026-10-26");
    assert.equal(second.signedUp, 2);
    assert.deepEqual(second.source, [{ source: "unknown", people: 2 }]);
  });

  it("reports the first successful request and time to first 200 separately from the first attempt (ENG-890)", async () => {
    const service = await createService();
    const directory = service.directory();
    const admit = (githubId: number, at: number) =>
      directory.admit({ githubId, login: `p${githubId}`, isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: at });
    await admit(20, MON + 1000);
    await admit(21, MON + 2000);
    const req = (githubId: number, at: number, status: string) =>
      directory.recordRequest({ githubId, isAdmin: false, at, model: MODEL, promptTokens: 100, completionTokens: 10, cachedTokens: 0, chargedTokens: 110, costUsd: 0.001, status, latencyMs: 100 });
    // 20: its first attempt fails (abandoned), its first ok request is ~180 min in.
    await req(20, MON + 3_600_000, "abandoned");
    await req(20, MON + 3 * 3_600_000 + 1000, "ok");
    // 21: only a failed attempt (upstream_error), never a success.
    await req(21, MON + 600_000, "upstream_error");
    const data = await metrics(service, "2026-10-26", "2026-10-26");
    const week = data.signupFirst[0];
    assert.equal(week.signedUp, 2);
    assert.equal(week.firstRequest, 2, "both made a recorded attempt");
    assert.equal(week.withFirstRequestAt, 2);
    assert.equal(week.medianMinutesToFirstRequest, 35, "median of ~60 and ~10 minutes");
    assert.equal(week.firstOkRequest, 1, "only 20 had a successful request");
    assert.equal(week.medianMinutesToFirstOk, 180, "20's first ok, 180 minutes in");
    // The whole-window funnel carries the same split.
    assert.equal(data.funnel.firstRequest, 2);
    assert.equal(data.funnel.firstOkRequest, 1);
  });
});

describe("ENG-721 sign-up route x first-touch source", () => {
  it("breaks each sign-up week down by admitted_via and first-touch source, leaving out blocked, admins and internal accounts", async () => {
    const service = await createService();
    const directory = service.directory();
    const campaign = (source: string, campaign: string) => ({ source, medium: "social", campaign, ref: "" });
    const admit = (githubId: number, at: number, extra: Record<string, unknown> = {}) =>
      directory.admit({ githubId, login: `p${githubId}`, isAdmin: false, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: at, ...extra });

    // Two open sign-ups: one tagged producthunt, one with no tags (NULL -> unknown).
    await admit(60, MON + 1000, { signupCampaign: campaign("producthunt", "launch") });
    await admit(61, MON + 2000);
    // One web sign-up (startFreePlan): admitted_via web, source direct.
    await directory.startFreePlan({ githubId: 62, login: "p62", email: "p62@example.com", emailNorm: "p62@example.com", signupSource: "direct", config: FREE_PLAN_DEFAULTS, now: MON + 3000 });
    // One invite sign-up: admitted_via invite:<id>.
    const [{ id, code }] = await directory.createInvites({ count: 1, note: null, createdBy: 1, now: MON + 3500 });
    await directory.admit({ githubId: 63, login: "p63", isAdmin: false, inviteCode: code, clientDeviceId: null, accountTooNew: false, openAdmission: false, inviteOnly: true, maxActive: 50, now: MON + 4000 });
    // Excluded in the same week: an admin, a blocked person, and an internal account.
    await admit(64, MON + 5000, { isAdmin: true });
    await admit(65, MON + 6000);
    await directory.setPersonStatus(65, "blocked");
    await admit(66, MON + 7000);
    await directory.flagInternalAccount({ githubId: 66, name: "eng721 internal", actor: { githubId: 1, login: "owner", now: MON + 7500 } });

    const data = await metrics(service, "2026-10-26", "2026-10-26");
    assert.equal(data.signupFirst.length, 1);
    const week = data.signupFirst[0];
    assert.equal(week.signupWeek, "2026-10-26");
    assert.deepEqual(week.via, [
      {
        via: "open",
        people: 2,
        source: [
          { source: "producthunt", people: 1 },
          { source: "unknown", people: 1 },
        ],
      },
      { via: `invite:${id}`, people: 1, source: [{ source: "unknown", people: 1 }] },
      { via: "web", people: 1, source: [{ source: "direct", people: 1 }] },
    ]);
    assert.equal(week.via.some((route: { via: string }) => route.via === "admin"), false, "no admin route");
    assert.equal(week.via.reduce((sum: number, route: { people: number }) => sum + route.people, 0), 4, "blocked and internal people are not counted");
    // Existing week fields count every sign-up except internal service accounts (and
    // @synthetic.dl.new test accounts): 6 of the 7; the via breakdown above also drops the
    // admin and blocked rows.
    assert.equal(week.signedUp, 6);
    assert.deepEqual(week.source, [
      { source: "unknown", people: 4 },
      { source: "direct", people: 1 },
      { source: "producthunt", people: 1 },
    ]);
    assert.deepEqual(week.campaign, [
      { campaign: "unknown", people: 5 },
      { campaign: "launch", people: 1 },
    ]);
  });
});
