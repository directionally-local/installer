import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { NOW, createService, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { campaignReadout, type ReadoutSql } from "../src/campaign-readout.js";

/**
 * ENG-609: GET /admin/campaigns and GET /admin/campaigns/<slug>. Seeded rows and counts only; the
 * touches are ENG-607's `people.first_touch`/`last_touch` JSON columns, which are live.
 */

const DAY = 86_400_000;
const FROM = NOW - 3 * DAY;
const TO = NOW;

/** The Directory's own SQLite, to seed the rows the endpoints read. */
function dbOf(service: Service): DatabaseSync {
  service.directory();
  return (service.namespaces.DIRECTORY!.instances.get("directory")!.state as unknown as { db: DatabaseSync }).db;
}

const touch = (campaign: string) => JSON.stringify({ source: "x", medium: "social", campaign, content: "", ref: "", path: "", at: FROM });

function person(db: DatabaseSync, id: number, first: string | null, last: string | null, at: number, status = "active", signupCampaign: string | null = null): void {
  db.prepare(
    "INSERT INTO people (github_id, login, status, admitted_at, admitted_via, signup_campaign, first_touch, last_touch, last_touch_at) VALUES (?, ?, ?, ?, 'web', ?, ?, ?, ?)",
  ).run(id, `acct_${id}`, status, at, signupCampaign, first === null ? null : touch(first), last === null ? null : touch(last), last === null ? null : at);
}

function visit(db: DatabaseSync, campaign: string, n: number, day: number): void {
  db.prepare("INSERT INTO web_campaign_daily (day, source, medium, campaign, ref, step, n) VALUES (?, 'x', 'social', ?, '', 'visited', ?)").run(day, campaign, n);
}

function paid(db: DatabaseSync, account: number, plan: string, at: number): void {
  db.prepare("INSERT INTO paid_checkouts (session_id, plan, paid_at, claimed_by, trial) VALUES (?, ?, ?, ?, 0)").run(`cs_${account}_${at}`, plan, at, account);
}

async function world(): Promise<{ service: Service; db: DatabaseSync }> {
  const service = await createService({});
  const db = dbOf(service);
  visit(db, "partner-a", 10, Math.floor(FROM / DAY) + 1);
  visit(db, "partner-b", 3, Math.floor(FROM / DAY) + 1);
  // 101 and 102 arrived on partner-a; 102 later came back on partner-b.
  person(db, 101, "partner-a", "partner-a", FROM + DAY);
  person(db, 102, "partner-a", "partner-b", FROM + 2 * DAY);
  person(db, 103, "partner-b", "partner-b", FROM + DAY);
  // 104 has no touch at all; 105's touch carries no campaign. Both are unknown.
  person(db, 104, null, null, FROM + DAY);
  person(db, 105, "", "", FROM + 2 * DAY);
  // 106 arrived on partner-a but is blocked: never counted.
  person(db, 106, "partner-a", "partner-a", FROM + DAY, "blocked");
  paid(db, 101, "plus", FROM + 2 * DAY);
  paid(db, 103, "plus", FROM + 2 * DAY);
  return { service, db };
}

const window = () => `from=${new Date(FROM).toISOString()}&to=${new Date(TO).toISOString()}`;

describe("admin: the campaign readout", () => {
  it("lists every campaign by first and last touch, with the unknown row and its share", async () => {
    const { service } = await world();
    const response = await service.request("GET", `/admin/campaigns?${window()}`, { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as Record<string, any>;
    const byName = new Map<string, any>(body.campaigns.map((row: any) => [row.campaign, row]));
    assert.deepEqual(
      { ...byName.get("partner-a") },
      { campaign: "partner-a", visits: 10, signUpsFirstTouch: 2, signUpsLastTouch: 1, paidSubsFirstTouch: 1, paidSubsLastTouch: 1, mrrListUsd: 20 },
    );
    const partnerB = byName.get("partner-b");
    assert.equal(partnerB.visits, 3);
    assert.equal(partnerB.signUpsFirstTouch, 1);
    assert.equal(partnerB.signUpsLastTouch, 2, "102's last touch moved it here");
    assert.equal(partnerB.mrrListUsd, 20, "a paid subscription counts at its plan's list price");
    assert.equal(body.unknown.signUps, 2, "no touch and an empty campaign both count as unknown; a blocked account never does");
    assert.equal(body.unknown.paidSubs, 0);
    assert.equal(body.totals.signUps, 5);
    assert.equal(body.totals.mrrListUsd, 40);
    assert.ok(Math.abs(body.unknownShareOfSignUps - 0.4) < 1e-9);
    assert.ok(!JSON.stringify(body).includes("acct_"), "never an identity");
  });

  it("keeps a partner tag as it is (the alias map ships empty)", async () => {
    const { service, db } = await world();
    person(db, 201, "accelr8", "accelr8", FROM + DAY);
    const response = await service.request("GET", `/admin/campaigns?${window()}`, { headers: { cookie: await adminCookie(service) } });
    const body = (await response.json()) as Record<string, any>;
    const accelr8 = body.campaigns.find((row: any) => row.campaign === "accelr8");
    assert.ok(accelr8, "a partner tag is already canonical (Joe's scheme) and counts as itself");
    assert.equal(accelr8.signUpsFirstTouch, 1);
  });

  it("gives one campaign its last 7 days and the latest sign-up, and 404s an empty one", async () => {
    const { service } = await world();
    const cookie = await adminCookie(service);
    const one = await service.request("GET", "/admin/campaigns/partner-a", { headers: { cookie } });
    assert.equal(one.status, 200, await one.clone().text());
    const body = (await one.json()) as Record<string, any>;
    assert.equal(body.campaign, "partner-a");
    assert.equal(body.signUpsFirstTouch, 2);
    assert.equal(body.latestSignUpAt, new Date(FROM + 2 * DAY).toISOString());
    assert.equal((await service.request("GET", "/admin/campaigns/nobody", { headers: { cookie } })).status, 404);
  });

  it("refuses a non-admin, a write and a bad window", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const user = (await service.signIn({ id: 4242, login: "someone" })).access_token;
    assert.equal((await service.request("GET", "/admin/campaigns", { token: user })).status, 401, "ENG-410: a device token is never an admin one");
    const cookie = await adminCookie(service);
    assert.equal((await service.request("POST", "/admin/campaigns", { headers: { cookie }, body: {} })).status, 405);
    assert.equal((await service.request("GET", "/admin/campaigns?from=nope", { headers: { cookie } })).status, 400);
    assert.equal(
      (await service.request("GET", `/admin/campaigns?from=${new Date(TO).toISOString()}&to=${new Date(FROM).toISOString()}`, { headers: { cookie } })).status,
      400,
      "from after to",
    );
  });

  it("falls back to signup_campaign only when the touch columns are absent (a database from before ENG-607)", () => {
    // A stub over a people table that has no first_touch/last_touch, the state main was in before 607.
    const sql: ReadoutSql = {
      exec<T>(query: string, ...bindings: unknown[]): { toArray(): T[] } {
        void bindings;
        const rows: unknown[] = [];
        if (query.startsWith("PRAGMA table_info(people)")) {
          rows.push({ name: "github_id" }, { name: "status" }, { name: "signup_campaign" });
        } else if (query.includes("sqlite_master")) {
          // no internal_accounts table
        } else if (query.includes("web_campaign_daily")) {
          // no visits
        } else if (query.includes("FROM people WHERE admitted_at")) {
          rows.push({ github_id: 1, status: "active", admitted_at: FROM + DAY, signup_campaign: "legacy-campaign", first: null, last: null });
        }
        return { toArray: () => rows as T[] };
      },
    };
    const readout = campaignReadout(sql, { from: FROM, to: TO, adminIds: [] });
    assert.equal(readout.rows.find((row) => row.campaign === "legacy-campaign")?.signUpsFirstTouch, 1);
  });
});
