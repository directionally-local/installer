import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createInvite, createService, MODEL } from "./harness.js";
import { adminCookie } from "./admin-web.js";
import { accountIdOf } from "../src/accounts.js";
import { activeGrantsByCampaign, freeOverCapNoGrant, grantCampaign, topBurners, type QueryAccount } from "../src/admin-queries.js";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const FACTOR = 0.0641;

function account(over: Partial<QueryAccount> = {}): QueryAccount {
  return { githubId: 100, login: "alice", isAdmin: false, status: "active", plan: "free", realTokens: 0, requests: 0, capped: false, grants: [], ...over };
}

describe("named admin queries: pure", () => {
  it("names a grant's campaign: an admin grant by its id, referrals as referral, others as stored", () => {
    assert.equal(grantCampaign("grant:talkbill"), "talkbill");
    assert.equal(grantCampaign("grant:"), "grant");
    assert.equal(grantCampaign("ref-welcome-42"), "referral");
    assert.equal(grantCampaign("ref-42"), "referral");
    assert.equal(grantCampaign("claim:abcd1234"), "claim");
    assert.equal(grantCampaign("ref-welcome-9"), "referral");
    assert.equal(grantCampaign("grant:plus-50m"), "plus-50m");
  });

  it("groups active grants by campaign, leaving out admins, packs, legacy rows, spent and expired rows", () => {
    const rows = activeGrantsByCampaign(
      [
        account({ githubId: 1, grants: [{ id: "grant:spring", tokens: 5000, used: 1000, left: 4000, expiresAt: NOW + 1 }, { id: "grant:old", tokens: 5000, used: 5000, left: 0, expiresAt: NOW + 1 }] }),
        account({ githubId: 2, grants: [{ id: "grant:spring", tokens: 2000, used: 0, left: 2000, expiresAt: NOW + 1 }, { id: "pack:cs_1", tokens: 9000, used: 0, left: 9000, expiresAt: NOW + 1 }] }),
        account({ githubId: 3, grants: [{ id: "grant:expired", tokens: 7000, used: 0, left: 7000, expiresAt: NOW - 1 }, { id: "ref-welcome-9", tokens: 1000, used: 0, left: 1000, expiresAt: NOW + 1 }, { id: "claim:abcd1234", tokens: 500, used: 0, left: 500, expiresAt: NOW + 1 }, { id: "4242", tokens: 9000, used: 0, left: 9000, expiresAt: NOW + 1 }] }),
        account({ githubId: 4, isAdmin: true, grants: [{ id: "grant:adminonly", tokens: 9000, used: 0, left: 9000, expiresAt: NOW + 1 }] }),
      ],
      NOW,
      FACTOR,
    );
    assert.deepEqual(rows.map((row) => [row.campaign, row.accounts, row.grants, row.tokens, row.used, row.left]), [
      ["spring", 2, 2, 7000, 1000, 6000],
      ["referral", 1, 1, 1000, 0, 1000],
      ["claim", 1, 1, 500, 0, 500],
    ]);
    assert.equal(rows[0]!.realLeft, Math.round(6000 / FACTOR));
  });

  it("lists non-admin Free accounts at or over the cap with no active grant", () => {
    const rows = freeOverCapNoGrant(
      [
        account({ githubId: 1, login: "capped", capped: true, realTokens: 12_000_000, requests: 4 }),
        account({ githubId: 2, login: "granted", capped: true, realTokens: 20_000_000, grants: [{ id: "grant:x", tokens: 5000, used: 0, left: 5000, expiresAt: NOW + 1 }] }),
        account({ githubId: 3, login: "under", capped: false, realTokens: 1_000 }),
        account({ githubId: 4, login: "paid", plan: "plus", capped: true, realTokens: 300_000_000 }),
        account({ githubId: 5, login: "admin", isAdmin: true, capped: true, realTokens: 99_000_000 }),
      ],
      NOW,
    );
    assert.deepEqual(rows, [{ githubId: 1, login: "capped", status: "active", realTokens: 12_000_000, requests: 4 }]);
  });

  it("ranks top burners by real tokens with plan and active grant balance, admins out", () => {
    const rows = topBurners(
      [
        account({ githubId: 1, login: "heavy", plan: "plus", realTokens: 500_000_000, requests: 50, grants: [{ id: "grant:spring", tokens: 5000, used: 1000, left: 4000, expiresAt: NOW + 1 }] }),
        account({ githubId: 2, login: "admin", isAdmin: true, realTokens: 9_000_000_000 }),
        account({ githubId: 3, login: "free", realTokens: 8_000_000 }),
      ],
      2,
      NOW,
      FACTOR,
    );
    assert.deepEqual(rows.map((row) => [row.login, row.plan, row.grants.length]), [
      ["heavy", "plus", 1],
      ["free", "free", 0],
    ]);
    assert.equal(rows[0]!.grants[0]!.campaign, "spring");
    assert.equal(rows[0]!.grants[0]!.realLeft, Math.round(4000 / FACTOR));
    assert.equal(rows[0]!.grantRealLeft, Math.round((4000 / FACTOR) * 100) / 100);
  });
});

describe("GET /admin/queries", () => {
  async function scenario() {
    const service = await createService();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const invite = await createInvite(service);
    const alice = await service.signIn({ id: 100, login: "alice" }, { invite });
    assert.ok(alice.access_token);
    const cookie = await adminCookie(service);
    const freePlan = await service.request("POST", "/admin/config", { headers: { cookie }, body: { freePlan: "on" } });
    assert.equal(freePlan.status, 200, await freePlan.clone().text());
    return { service, cookie };
  }

  it("is admins only and lists the queries", async () => {
    const { service, cookie } = await scenario();
    assert.equal((await service.request("GET", "/admin/queries")).status, 401);
    const response = await service.request("GET", "/admin/queries", { headers: { cookie } });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { queries: Array<{ name: string; description: string }>; fetchedAt: string };
    assert.deepEqual(body.queries.map((query) => query.name), ["active-grants", "free-over-cap-no-grant", "top-burners", "speed-exposure", "account-email-hashes"]);
    assert.equal(body.fetchedAt, new Date(body.fetchedAt).toISOString());
    assert.equal((await service.request("GET", "/admin/queries/nope", { headers: { cookie } })).status, 404);
    assert.equal((await service.request("POST", "/admin/queries", { headers: { cookie } })).status, 405);
  });

  it("answers each query with its source and fetched-at time; a grant shows up by campaign and on the burner", async () => {
    const { service, cookie } = await scenario();
    const granted = await service.request("POST", "/admin/people/100/grant", { headers: { cookie }, body: { id: "campaign-a", realTokens: 50_000_000, days: 30 } });
    assert.equal(granted.status, 200, await granted.clone().text());

    const grants = (await (await service.request("GET", "/admin/queries/active-grants", { headers: { cookie } })).json()) as { query: string; source: string; fetchedAt: string; rows: Array<Record<string, any>> };
    assert.equal(grants.query, "active-grants");
    assert.match(grants.source, /\/admin\/queries/);
    assert.equal(grants.fetchedAt, new Date(grants.fetchedAt).toISOString());
    assert.equal(grants.rows.length, 1);
    assert.equal(grants.rows[0]!.campaign, "campaign-a");
    assert.equal(grants.rows[0]!.accounts, 1);
    assert.equal(grants.rows[0]!.grants, 1);
    assert.ok(grants.rows[0]!.realLeft > 49_000_000, JSON.stringify(grants.rows[0]));

    const free = (await (await service.request("GET", "/admin/queries/free-over-cap-no-grant", { headers: { cookie } })).json()) as { rows: unknown[] };
    assert.deepEqual(free.rows, [], "the only account has an active grant");

    const burners = (await (await service.request("GET", "/admin/queries/top-burners?limit=5", { headers: { cookie } })).json()) as { rows: Array<{ login: string; plan: string; grants: Array<{ campaign: string }>; grantRealLeft: number }> };
    assert.equal(burners.rows.length, 1);
    assert.equal(burners.rows[0]!.login, "alice");
    assert.equal(typeof burners.rows[0]!.plan, "string");
    assert.equal(burners.rows[0]!.grants[0]!.campaign, "campaign-a");
    assert.ok(burners.rows[0]!.grantRealLeft > 49_000_000);

    assert.equal((await service.request("GET", "/admin/queries/top-burners?limit=0", { headers: { cookie } })).status, 400);
    assert.equal((await service.request("GET", "/admin/queries/active-grants?limit=5", { headers: { cookie } })).status, 400);
  });

  it("never returns a claim token: the raw id is never in active-grants or top-burners", async () => {
    const { service, cookie } = await scenario();
    const { accountObjectName } = await import("../src/accounts.js");
    const token = "tkn_0123456789abcdefghijklmnopqrstuvwxyzXYZ";
    assert.equal(token.length, 43);
    const doAccount = service.namespaces.ACCOUNT!.getByName(accountObjectName(100)) as { grantTopup(input: unknown): Promise<unknown> };
    await doAccount.grantTopup({ id: `claim:${token}`, tokens: 5000, createdAt: service.clock.now, expiresAt: service.clock.now + 60 * 86_400_000, model: MODEL });

    for (const path of ["/admin/queries/active-grants", "/admin/queries/top-burners?limit=10"]) {
      const response = await service.request("GET", path, { headers: { cookie } });
      assert.equal(response.status, 200, await response.clone().text());
      const text = await response.text();
      assert.ok(!text.includes(token), `${path} leaked the claim token`);
      assert.ok(!text.includes(token.slice(8)), `${path} leaked the token past its 8-character label`);
      const body = JSON.parse(text) as { rows: Array<Record<string, any>> };
      if (path.includes("active-grants")) {
        assert.equal(body.rows[0]!.campaign, "claim");
        assert.equal(body.rows[0]!.grants, 1);
      } else {
        assert.equal(body.rows[0]!.grants[0]!.id, `claim:${token.slice(0, 8)}`);
        assert.equal(body.rows[0]!.grants[0]!.campaign, "claim");
      }
    }
  });

  it("finds one account in GET /admin/people by login or acct_id", async () => {
    const { service, cookie } = await scenario();
    const byLogin = (await (await service.request("GET", "/admin/people?login=Alice", { headers: { cookie } })).json()) as { people: Array<{ login: string }> };
    assert.deepEqual(byLogin.people.map((person) => person.login), ["alice"]);
    const byAcct = (await (await service.request("GET", `/admin/people?acct_id=${accountIdOf(100)}`, { headers: { cookie } })).json()) as { people: Array<{ login: string }> };
    assert.deepEqual(byAcct.people.map((person) => person.login), ["alice"]);
    const none = (await (await service.request("GET", "/admin/people?login=nobody-here", { headers: { cookie } })).json()) as { people: unknown[] };
    assert.deepEqual(none.people, []);
    assert.equal((await service.request("GET", "/admin/people?acct_id=nope", { headers: { cookie } })).status, 400);
  });
});
