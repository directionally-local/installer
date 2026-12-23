import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, adminSignIn, completion, createInvite, createService, errorCode, MODEL, NOW, usage, type Service } from "./harness.js";

/**
 * ENG-410: /admin takes only the dashboard's browser session. Setup signs the admin in through
 * the dashboard (an `__Host-dl_admin` cookie) and alice through the CLI's device flow.
 */
async function setup(): Promise<{ service: Service; adminCookie: string; token: string }> {
  const service = await createService();
  // The owner's CLI sign-in admits them to the directory (the dashboard sign-in doesn't); the
  // dashboard session is what /admin takes.
  await service.signIn({ id: ADMIN_ID, login: "owner" });
  const adminCookie = await adminSignIn(service.request);
  const token = (await service.signIn({ id: 100, login: "alice" }, { invite: await createInvite(service) })).access_token;
  return { service, adminCookie, token };
}

describe("admin auth", () => {
  it("needs the admin's browser session, never a CLI or device token", async () => {
    const { service, adminCookie, token } = await setup();
    const anonymous = await service.request("GET", "/admin/people");
    assert.equal(anonymous.status, 401);
    assert.equal(await errorCode(anonymous), "invalid_token");
    // Alice's device-flow access token is not an admin credential, as a bearer or as a cookie.
    const member = await service.request("GET", "/admin/people", { token });
    assert.equal(member.status, 401);
    assert.equal(await errorCode(member), "invalid_token");
    for (const path of ["/admin/metrics", "/admin/spend", "/admin/invites", "/admin/people/100", "/v1/admin/metrics"]) {
      assert.equal((await service.request("GET", path, { token })).status, 401, path);
    }
    assert.equal((await service.request("GET", "/admin/people", { headers: { cookie: `__Host-dl_admin=${token}` } })).status, 401);
    // The admin's own device-flow token isn't one either: only the session sign-in is.
    const owner = (await service.signIn({ id: ADMIN_ID, login: "owner" })).access_token;
    assert.equal((await service.request("GET", "/admin/people", { token: owner })).status, 401);
    // A server key as the bearer is refused too.
    const key = ((await (await service.request("POST", "/v1/keys", { token, body: { name: "box" } })).json()) as { key?: string }).key;
    if (key) assert.equal((await service.request("GET", "/admin", { token: key })).status, 401);
    // The dashboard's session works.
    assert.equal((await service.request("GET", "/admin/people", { headers: { cookie: adminCookie } })).status, 200);
  });

  it("exchanges an admin's refresh token at POST /admin/session without spending it; the token works on /admin and /v1/admin", async () => {
    const service = await createService();
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const exchange = async () => {
      const response = await service.request("POST", "/admin/session", { body: { refresh_token: admin.refresh_token } });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as { access_token: string; token_type: string; expires_in: number };
    };
    const first = await exchange();
    assert.deepEqual([first.token_type, first.expires_in], ["Bearer", 3600]);
    // Two exchanges of the same token both work: the token isn't consumed by either.
    const second = await exchange();
    for (const { access_token } of [first, second]) {
      assert.equal((await service.request("GET", "/v1/admin/metrics", { token: access_token })).status, 200);
      assert.equal((await service.request("GET", "/admin/people", { token: access_token })).status, 200);
      assert.equal((await service.request("GET", "/admin", { token: access_token })).status, 200);
    }
    // A tampered token isn't one.
    assert.equal((await service.request("GET", "/admin/people", { token: `${first.access_token}x` })).status, 401);
    // The CLI session is untouched: the same refresh token still refreshes at /v1/token/refresh.
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: admin.refresh_token } })).status, 200);
  });

  it("signs the exchange token with the refresh token's session, so signing that CLI session out ends it too", async () => {
    const service = await createService();
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const { access_token } = (await (await service.request("POST", "/admin/session", { body: { refresh_token: admin.refresh_token } })).json()) as { access_token: string };
    assert.equal((await service.request("GET", "/v1/admin/metrics", { token: access_token })).status, 200);
    const out = await service.request("POST", "/v1/token/revoke", { body: { refresh_token: admin.refresh_token } });
    assert.equal(out.status, 200, await out.clone().text());
    assert.equal((await service.request("GET", "/v1/admin/metrics", { token: access_token })).status, 401);
  });

  it("refuses a non-admin's refresh token at POST /admin/session with 403, and their CLI token still refreshes", async () => {
    const { service } = await setup();
    const alice = await service.signIn({ id: 100, login: "alice" });
    const refused = await service.request("POST", "/admin/session", { body: { refresh_token: alice.refresh_token } });
    assert.equal(refused.status, 403);
    assert.equal(await errorCode(refused), "forbidden");
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: alice.refresh_token } })).status, 200);
  });

  it("refuses an unknown or expired refresh token at POST /admin/session with 401", async () => {
    const service = await createService();
    for (const body of [{}, { refresh_token: "" }, { refresh_token: "not-a-token" }, { refresh_token: 7 }] as unknown[]) {
      const response = await service.request("POST", "/admin/session", { body });
      assert.equal(response.status, 401, JSON.stringify(body));
      assert.equal(await errorCode(response), "invalid_grant");
    }
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    service.clock.now += 31 * 86_400_000; // past REFRESH_TTL_MS
    assert.equal((await service.request("POST", "/admin/session", { body: { refresh_token: admin.refresh_token } })).status, 401);
  });

  it("refuses a rotated refresh token at POST /admin/session and revokes the family (ENG-1064)", async () => {
    const service = await createService();
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const old = admin.refresh_token;
    const refreshed = await service.request("POST", "/v1/token/refresh", { body: { refresh_token: old } });
    assert.equal(refreshed.status, 200);
    const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
    service.clock.now += 20 * 86_400_000; // far past the reuse grace
    const exchange = await service.request("POST", "/admin/session", { body: { refresh_token: old } });
    assert.equal(exchange.status, 401);
    assert.equal(await errorCode(exchange), "invalid_grant");
    // The replay ended the family: the current token can no longer refresh.
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: next.refresh_token } })).status, 401);
  });

  it("a rotated token presented at POST /admin/session inside the reuse grace is refused without revoking the family (ENG-1064)", async () => {
    const service = await createService();
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const old = admin.refresh_token;
    const next = (await (await service.request("POST", "/v1/token/refresh", { body: { refresh_token: old } })).json()) as { access_token: string; refresh_token: string };
    service.clock.now += 2 * 60_000; // inside REFRESH_REUSE_GRACE_MS (5 min)
    const exchange = await service.request("POST", "/admin/session", { body: { refresh_token: old } });
    assert.equal(exchange.status, 401);
    assert.equal(await errorCode(exchange), "invalid_grant");
    // The family is NOT revoked: the current token still refreshes and its exchange works.
    const again = await service.request("POST", "/v1/token/refresh", { body: { refresh_token: next.refresh_token } });
    assert.equal(again.status, 200, await again.clone().text());
    const rotated = (await again.json()) as { refresh_token: string };
    const fresh = await service.request("POST", "/admin/session", { body: { refresh_token: rotated.refresh_token } });
    assert.equal(fresh.status, 200, await fresh.clone().text());
  });

  it("a used and expired refresh token still revokes the live family (ENG-1064)", async () => {
    const service = await createService();
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const first = await service.request("POST", "/v1/token/refresh", { body: { refresh_token: admin.refresh_token } });
    assert.equal(first.status, 200);
    const next = (await first.json()) as { refresh_token: string };
    service.clock.now += 20 * 86_400_000;
    const second = await service.request("POST", "/v1/token/refresh", { body: { refresh_token: next.refresh_token } });
    assert.equal(second.status, 200);
    const next2 = (await second.json()) as { refresh_token: string };
    service.clock.now += 20 * 86_400_000; // the original admin.refresh_token is now used and expired; next2 is still live
    const exchange = await service.request("POST", "/admin/session", { body: { refresh_token: admin.refresh_token } });
    assert.equal(exchange.status, 401);
    assert.equal(await errorCode(exchange), "invalid_grant");
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: next2.refresh_token } })).status, 401);
  });

  it("a rotated token replayed at POST /admin/session ends the family's live access tokens too (ENG-1064)", async () => {
    const service = await createService();
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const old = admin.refresh_token;
    const next = (await (await service.request("POST", "/v1/token/refresh", { body: { refresh_token: old } })).json()) as { access_token: string; refresh_token: string };
    service.clock.now += 6 * 60_000; // past the reuse grace, inside the access token's hour
    assert.equal((await service.request("GET", "/v1/me", { token: next.access_token })).status, 200);
    const exchange = await service.request("POST", "/admin/session", { body: { refresh_token: old } });
    assert.equal(exchange.status, 401);
    assert.equal((await service.request("GET", "/v1/me", { token: next.access_token })).status, 401);
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: next.refresh_token } })).status, 401);
  });

  it("rotate then exchange works for the shared admin login, and the exchange has its own 10/h limiter (ENG-1064)", async () => {
    const service = await createService();
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const refreshed = await service.request("POST", "/v1/token/refresh", { body: { refresh_token: admin.refresh_token } });
    assert.equal(refreshed.status, 200);
    const next = (await refreshed.json()) as { refresh_token: string };
    // adm.py rotates the shared CLI sign-in and exchanges the new, unused token.
    for (let i = 0; i < 10; i++) {
      const exchange = await service.request("POST", "/admin/session", { body: { refresh_token: next.refresh_token } });
      assert.equal(exchange.status, 200, `exchange ${i + 1}`);
    }
    const over = await service.request("POST", "/admin/session", { body: { refresh_token: next.refresh_token } });
    assert.equal(over.status, 429);
    assert.equal(await errorCode(over), "rate_limited");
    // The refresh route's own limiter is separate: the unused token still refreshes.
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: next.refresh_token } })).status, 200);
  });

  it("a familyOf result without usedAt (old AuthObject during a deploy) still mints an admin session (ENG-1064)", async () => {
    const service = await createService();
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    // During the 5% canary a new Worker can reach an AuthObject still running the old code, whose
    // familyOf() has no usedAt field at all. That is an unused token, not a replay.
    const authObject = service.namespaces.AUTH!.getByName("auth") as { familyOf: (token: string) => Promise<Record<string, unknown> | undefined> };
    const original = authObject.familyOf.bind(authObject);
    authObject.familyOf = async (token: string) => {
      const found = await original(token);
      if (!found) return undefined;
      const { usedAt: _omit, ...skewed } = found;
      return skewed;
    };
    const exchange = await service.request("POST", "/admin/session", { body: { refresh_token: admin.refresh_token } });
    assert.equal(exchange.status, 200, await exchange.clone().text());
    // Nothing was revoked: the token still refreshes.
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: admin.refresh_token } })).status, 200);
  });

  it("refuses a dl_sk_ key as a bearer on /admin", async () => {
    const service = await createService();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    // A dl_sk_ tool key, as an account on a paid plan makes one.
    const made = (await service.account(ADMIN_ID).createKey({ name: "script", now: service.clock.now, kind: "tool", format: "dl_sk" })) as { ok: true; key: string };
    const key = made.key;
    assert.match(key, /^dl_sk_/);
    assert.equal((await service.request("GET", "/admin", { token: key })).status, 401);
    assert.equal((await service.request("GET", "/v1/admin/metrics", { token: key })).status, 401);
  });
});

describe("admin endpoints", () => {
  it("lists people with this week's usage", async () => {
    const { service, adminCookie, token } = await setup();
    service.setOpenRouter(() => completion(usage(300, 20, 100, 0.002)));
    await service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [] } });
    const body = (await (await service.request("GET", "/admin/people", { headers: { cookie: adminCookie } })).json()) as {
      people: Array<{ login: string; isAdmin: boolean; admittedVia: string; allowance: { usedThisWeek: number; spentUsdThisWeek: number; budgets: Record<string, { spentUsd: number }> } }>;
    };
    assert.deepEqual(body.people.map((person) => person.login), ["owner", "alice"]);
    assert.equal(body.people[0]!.isAdmin, true);
    assert.match(body.people[1]!.admittedVia, /^invite:/);
    // A DeepSeek request: DeepSeek's budget, not GPT-6's (the top-level fields).
    assert.equal(body.people[1]!.allowance.budgets.deepseek!.spentUsd, 0.002);
    assert.equal(body.people[1]!.allowance.budgets.gpt6!.spentUsd, 0);
    assert.equal(body.people[1]!.allowance.spentUsdThisWeek, 0);
    assert.equal(body.people[1]!.allowance.usedThisWeek, 0, "Luna's tokens are untouched");
    const pools = (await service.account(100).allowance(service.clock.now, { weeklyTokens: 50_000_000, weeklyUsd: undefined }, "deepseek")).pools;
    assert.equal(pools.deepseek.usedThisWeek, 200 + 20 + 2);
  });

  it("shows whether a person has stopped emails", async () => {
    const { service, adminCookie } = await setup();
    await service.directory().setEmailStop(100);
    const body = (await (await service.request("GET", "/admin/people", { headers: { cookie: adminCookie } })).json()) as {
      people: Array<{ login: string; contact: { address: string | null; updates: boolean | null; stopped: boolean } }>;
    };
    assert.equal(body.people.find((person) => person.login === "alice")!.contact.stopped, true);
    assert.equal(body.people.find((person) => person.login === "owner")!.contact.stopped, false);
  });

  it("shows the contact email and unsubscribe state on one person", async () => {
    const { service, adminCookie } = await setup();
    await service.directory().setEmailStop(100);
    type Contact = { address: string | null; updates: boolean | null; stopped: boolean };
    const detail = (await (await service.request("GET", "/admin/people/100", { headers: { cookie: adminCookie } })).json()) as { contact: Contact };
    assert.equal(detail.contact.stopped, true, "alice stopped emails");
    assert.deepEqual(Object.keys(detail.contact).sort(), ["address", "stopped", "updates"]);
    assert.ok(detail.contact.address === null || typeof detail.contact.address === "string");
    assert.ok(detail.contact.updates === null || typeof detail.contact.updates === "boolean");
    assert.equal(typeof detail.contact.stopped, "boolean");
    const owner = (await (await service.request("GET", `/admin/people/${ADMIN_ID}`, { headers: { cookie: adminCookie } })).json()) as { contact: Contact };
    assert.equal(owner.contact.stopped, false, "the owner has not stopped emails");
    const list = (await (await service.request("GET", "/admin/people", { headers: { cookie: adminCookie } })).json()) as { people: Array<{ githubId: number; contact: Contact }> };
    assert.deepEqual(list.people.find((person) => person.githubId === 100)!.contact, detail.contact, "the list and the detail agree");
  });

  it("creates and lists invites without revealing stored codes", async () => {
    const { service, adminCookie } = await setup();
    const created = await service.request("POST", "/admin/invites", { headers: { cookie: adminCookie }, body: { count: 3, note: "first cohort" } });
    assert.equal(created.status, 201);
    const { invites } = (await created.json()) as { invites: Array<{ code: string }> };
    assert.equal(invites.length, 3);
    for (const invite of invites) assert.match(invite.code, /^DL-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const listed = (await (await service.request("GET", "/admin/invites", { headers: { cookie: adminCookie } })).json()) as { invites: Array<Record<string, unknown>> };
    assert.equal(listed.invites.length, 4);
    assert.equal(listed.invites.filter((invite) => invite.usedBy === 100).length, 1);
    assert.ok(listed.invites.every((invite) => !("code" in invite)));
    assert.equal((await service.request("POST", "/admin/invites", { headers: { cookie: adminCookie }, body: { count: 500 } })).status, 400);
  });

  it("suspends and unsuspends", async () => {
    const { service, adminCookie, token } = await setup();
    assert.equal((await service.request("POST", "/admin/people/100/suspend", { headers: { cookie: adminCookie } })).status, 200);
    const refused = await service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [] } });
    assert.equal(refused.status, 403);
    assert.equal(await errorCode(refused), "suspended");
    await service.request("POST", "/admin/people/100/unsuspend", { headers: { cookie: adminCookie } });
    assert.equal((await service.request("POST", "/v1/chat/completions", { token, body: { model: MODEL, messages: [] } })).status, 200);
    assert.equal((await service.request("POST", "/admin/people/999/suspend", { headers: { cookie: adminCookie } })).status, 404);
  });

  it("adjusts a grant and puts it back to the default", async () => {
    const { service, adminCookie, token } = await setup();
    const set = await service.request("POST", "/admin/people/100/grant", { headers: { cookie: adminCookie }, body: { tokensPerWeek: 1_000_000, usdPerWeek: 1 } });
    const body = (await set.json()) as { allowance: { tokensPerWeek: number; usdPerWeek: number } };
    assert.equal(body.allowance.tokensPerWeek, 1_000_000);
    assert.equal(body.allowance.usdPerWeek, 1);
    await service.request("POST", "/admin/people/100/grant", { headers: { cookie: adminCookie }, body: { tokensPerWeek: null, usdPerWeek: null } });
    const me = (await (await service.request("GET", "/v1/me", { token })).json()) as { allowance: { tokensPerWeek: number; usdPerWeek: number } };
    assert.equal(me.allowance.tokensPerWeek, 50_000_000);
    assert.equal(me.allowance.usdPerWeek, 2);
    assert.equal((await service.request("POST", "/admin/people/100/grant", { headers: { cookie: adminCookie }, body: { tokensPerWeek: -1 } })).status, 400);
  });

  it("reports spend and caps", async () => {
    const { service, adminCookie } = await setup();
    const body = (await (await service.request("GET", "/admin/spend", { headers: { cookie: adminCookie } })).json()) as Record<string, unknown>;
    assert.equal(body.weekStart, "2026-11-02T00:00:00.000Z");
    assert.equal(body.spentUsd, 0);
    assert.deepEqual(body.caps, { globalWeeklyUsd: 2000, globalTotalUsd: 7000, perPersonWeeklyUsd: 2, deepseekWeeklyUsd: 8, weeklyTokens: 50_000_000 });
    assert.equal(body.paused, false);
  });
});

describe("events", () => {
  it("keeps only allowlisted props, ignores duplicate ids and caps a call at 100", async () => {
    const { service, adminCookie, token } = await setup();
    const repoHash = "a".repeat(64);
    const first = await service.request("POST", "/v1/events", {
      token,
      body: {
        events: [
          {
            id: "e1",
            type: "session.end",
            sessionId: "s1",
            at: "2026-11-04T11:00:00.000Z",
            props: { turns: 3, durationMs: 1500, toolCalls: { bash: 2, "bad name/../": 1 }, model: MODEL, prompt: "secret", path: "/home/x", repoHash, os: "darwin" },
          },
          { id: "e1", type: "session.end", props: {} },
          { id: "e2", type: "not.a.type" },
          { id: "e3", type: "pr.opened", sessionId: "s1", props: { repoHash: "https://github.com/x/y" } },
        ],
      },
    });
    assert.equal(first.status, 202);
    assert.deepEqual(await first.json(), { accepted: 2 });
    const again = await service.request("POST", "/v1/events", { token, body: { events: [{ id: "e1", type: "session.end" }, { id: "e4", type: "turn.end" }] } });
    assert.deepEqual(await again.json(), { accepted: 1 });

    type Detail = {
      events: { byType: Record<string, number>; recent: Array<{ id: string; props: Record<string, unknown> }> };
      sessions: { totalTurns: number; totalDurationMs: number };
    };
    const detail = (await (await service.request("GET", "/admin/people/100", { headers: { cookie: adminCookie } })).json()) as Detail;
    const stored = detail.events.recent.find((event) => event.id === "e1")!;
    assert.deepEqual(stored.props, { turns: 3, durationMs: 1500, model: MODEL, os: "darwin", repoHash, toolCalls: { bash: 2 } });
    assert.deepEqual(detail.events.recent.find((event) => event.id === "e3")!.props, {}, "a URL is not a hash");
    assert.equal(detail.sessions.totalTurns, 3);
    assert.equal(detail.sessions.totalDurationMs, 1500);

    const many = Array.from({ length: 150 }, (_, index) => ({ id: `bulk-${index}`, type: "turn.end" }));
    assert.deepEqual(await (await service.request("POST", "/v1/events", { token, body: { events: many } })).json(), { accepted: 100 });
    const after = (await (await service.request("GET", "/admin/people/100", { headers: { cookie: adminCookie } })).json()) as Detail;
    assert.equal(after.events.byType["turn.end"], 101);
  });

  it("needs a signed-in person", async () => {
    const { service } = await setup();
    assert.equal((await service.request("POST", "/v1/events", { body: { events: [] } })).status, 401);
  });
});

describe("metrics", () => {
  const DAY = 86_400_000;
  const MON = Date.parse("2026-10-26T00:00:00.000Z");

  async function fixture() {
    const service = await createService();
    const adminCookie = await adminSignIn(service.request);
    const directory = service.directory();
    const admit = (githubId: number, at: number, isAdmin = false) =>
      directory.admit({ githubId, login: `p${githubId}`, isAdmin, inviteCode: undefined, clientDeviceId: null, accountTooNew: false, openAdmission: true, inviteOnly: false, maxActive: 50, now: at }).then(() => isAdmin);
    await admit(ADMIN_ID, MON);
    await admit(10, MON + 1000);
    await admit(11, MON + DAY);
    await admit(12, MON + 7 * DAY + 1000);
    const record = (githubId: number, at: number, prompt: number, cached: number, out: number, cost: number, latency: number, status = "ok", isAdmin = false) =>
      directory.recordRequest({ githubId, isAdmin, at, model: MODEL, promptTokens: prompt, completionTokens: out, cachedTokens: cached, chargedTokens: prompt + out, costUsd: cost, status, latencyMs: latency });
    // Week of Oct 26: person 10 twice on Monday, 11 once on Tuesday (an error), the admin once.
    await record(10, MON + 3600_000, 1000, 900, 10, 0.01, 100);
    await record(10, MON + 7200_000, 2000, 1000, 20, 0.02, 300);
    await record(11, MON + DAY + 60_000, 500, 0, 5, 0.05, 200, "upstream_error");
    await record(ADMIN_ID, MON + 3600_000, 100, 0, 1, 0.5, 50, "ok", true);
    // Week of Nov 2: 10 again (second active week), 12 for the first time.
    await record(10, MON + 7 * DAY + 3600_000, 1000, 500, 10, 0.01, 400);
    await record(12, MON + 8 * DAY, 4000, 0, 100, 0.2, 1000);
    await directory.recordEvents(10, [
      { id: "a", type: "session.end", sessionId: "s", at: MON + 3700_000, props: {} },
      { id: "b", type: "pr.opened", sessionId: "s", at: MON + 3800_000, props: {} },
    ], NOW);
    await directory.recordEvents(11, [{ id: "c", type: "error", sessionId: "t", at: MON + DAY + 70_000, props: { errorCode: "x" } }], NOW);
    return { service, adminCookie };
  }

  it("also reports the funnel and retention with blocked accounts left out", async () => {
    const { service, adminCookie } = await fixture();
    const get = async () => (await (await service.request("GET", "/admin/metrics?from=2026-10-26&to=2026-11-03", { headers: { cookie: adminCookie } })).json()) as any;
    const before = await get();
    assert.deepEqual(before.funnelNotBlocked, { ...before.funnel, blocked: 0 });
    assert.deepEqual(before.retentionNotBlocked, before.retention);
    assert.equal((await service.request("POST", "/admin/people/10/block", { headers: { cookie: adminCookie } })).status, 200);
    const after = await get();
    assert.deepEqual(after.funnel, before.funnel, "the all-accounts funnel is unchanged");
    assert.deepEqual(after.weeklyActive, [
      { weekStart: "2026-10-26", activePeople: 2, activePeopleNotBlocked: 1, activePeopleInclInternal: 3, activePeopleInclInternalNotBlocked: 2 },
      { weekStart: "2026-11-02", activePeople: 2, activePeopleNotBlocked: 1, activePeopleInclInternal: 2, activePeopleInclInternalNotBlocked: 1 },
    ], "the external weekly series drops person 10 when blocked; the incl-internal one keeps the admin");
    assert.equal(after.funnelNotBlocked.blocked, 1);
    assert.equal(after.funnelNotBlocked.signedIn, before.funnel.signedIn - 1);
    assert.equal(after.funnelNotBlocked.firstPrOpened, before.funnel.firstPrOpened - 1, "person 10 opened the only PR");
    const sizes = (r: any[]) => r.reduce((n, c) => n + c.size, 0);
    assert.equal(sizes(after.retentionNotBlocked), sizes(after.retention) - 1);
  });

  it("computes the daily series, weekly active, retention, funnel and top people", async () => {
    const { service, adminCookie } = await fixture();
    const response = await service.request("GET", "/admin/metrics?from=2026-10-26&to=2026-11-03", { headers: { cookie: adminCookie } });
    assert.equal(response.status, 200);
    const metrics = (await response.json()) as any;

    assert.equal(metrics.daily.length, 9);
    const monday = metrics.daily[0];
    assert.deepEqual(
      { ...monday },
      {
        date: "2026-10-26",
        activePeople: 1,
        newSignups: 1,
        activePeopleInclInternal: 2,
        newSignupsInclInternal: 2,
        requests: 3,
        tokensIn: 3100,
        tokensCached: 1900,
        tokensOut: 31,
        cachedShare: 0.6129,
        costUsd: 0.53,
        errors: 0,
        errorEvents: 0,
        latencyP50Ms: 100,
        latencyP95Ms: 300,
        securitySessionsOffGpt6: 0,
        securityRefusalsOffGpt6: 0,
        noUsageRequests: 0,
        noUsagePeople: 0,
        noUsageChargedTokens: 0,
        noUsageCostUsd: 0,
      },
    );
    assert.equal(metrics.daily[1].errors, 1);
    assert.equal(metrics.daily[1].errorEvents, 1);
    assert.equal(metrics.daily[1].latencyP50Ms, 200);
    assert.equal(metrics.daily[2].requests, 0);
    assert.equal(metrics.daily[2].latencyP50Ms, null);

    assert.deepEqual(metrics.weeklyActive, [
      { weekStart: "2026-10-26", activePeople: 2, activePeopleNotBlocked: 2, activePeopleInclInternal: 3, activePeopleInclInternalNotBlocked: 3 },
      { weekStart: "2026-11-02", activePeople: 2, activePeopleNotBlocked: 2, activePeopleInclInternal: 2, activePeopleInclInternalNotBlocked: 2 },
    ]);

    const [october, november] = metrics.retention;
    assert.equal(october.signupWeek, "2026-10-26");
    assert.equal(october.size, 2);
    assert.deepEqual(october.weeks.map((week: any) => week.active), [2, 1]);
    assert.equal(october.weeks[1].rate, 0.5);
    assert.equal(november.size, 1);
    assert.deepEqual(november.weeks.map((week: any) => week.active), [1]);
    const [octoberIncl, novemberIncl] = metrics.retentionInclInternal;
    assert.equal(octoberIncl.size, 3);
    assert.deepEqual(octoberIncl.weeks.map((week: any) => week.active), [3, 1]);
    assert.equal(octoberIncl.weeks[1].rate, 0.3333);
    assert.equal(novemberIncl.size, 1);

    assert.deepEqual(metrics.funnel, { signedIn: 4, firstRequest: 4, firstOkRequest: 3, firstSessionEnd: 1, activeSecondWeek: 1, firstPrOpened: 1 });

    assert.deepEqual(metrics.top.byTokens.map((row: any) => row.githubId), [12, 10, 11, ADMIN_ID]);
    assert.deepEqual(metrics.top.byCost.map((row: any) => row.githubId), [ADMIN_ID, 12, 11, 10]);
    // ENG-350: every row carries the real-token total (prompt + completion), the request count
    // and the admin flag, matching the person_daily rows the fixture recorded.
    const cacheRow = (githubId: number) => metrics.cacheByPerson.find((row: any) => row.githubId === githubId);
    assert.deepEqual(
      [10, ADMIN_ID, 11, 12].map((githubId) => {
        const row = cacheRow(githubId);
        return { githubId: row.githubId, isAdmin: row.isAdmin, tokens: row.tokens, requests: row.requests };
      }),
      [
        { githubId: 10, isAdmin: false, tokens: 4040, requests: 3 },
        { githubId: ADMIN_ID, isAdmin: true, tokens: 101, requests: 1 },
        { githubId: 11, isAdmin: false, tokens: 505, requests: 1 },
        { githubId: 12, isAdmin: false, tokens: 4100, requests: 1 },
      ],
    );
    const ten = cacheRow(10);
    assert.equal(ten.tokensIn, 4000);
    assert.equal(ten.tokensCached, 2400);
    assert.equal(ten.cachedShare, 0.6);
    assert.equal(metrics.totals.costUsd, 0.29, "admin cost is reported apart");
    assert.equal(metrics.totals.adminCostUsd, 0.5);
  });

  it("summarises one person by week", async () => {
    const { service, adminCookie } = await fixture();
    const detail = (await (await service.request("GET", "/admin/people/10", { headers: { cookie: adminCookie } })).json()) as any;
    assert.equal(detail.login, "p10");
    const weeks = detail.weekly.slice(-2);
    assert.deepEqual(weeks.map((week: any) => [week.weekStart, week.requests, week.tokensIn, week.cachedShare]), [
      ["2026-10-26", 2, 3000, 0.6333],
      ["2026-11-02", 1, 1000, 0.5],
    ]);
    assert.equal(detail.sessions.count, 1);
    assert.equal(detail.events.byType["pr.opened"], 1);
    assert.equal((await service.request("GET", "/admin/people/424242", { headers: { cookie: adminCookie } })).status, 404);
  });

  it("validates the range", async () => {
    const service = await createService();
    const adminCookie = await adminSignIn(service.request);
    assert.equal((await service.request("GET", "/admin/metrics?from=2026-11-03&to=2026-11-01", { headers: { cookie: adminCookie } })).status, 400);
    assert.equal((await service.request("GET", "/admin/metrics?from=2024-01-01&to=2026-11-01", { headers: { cookie: adminCookie } })).status, 400);
    const defaults = (await (await service.request("GET", "/admin/metrics", { headers: { cookie: adminCookie } })).json()) as { daily: unknown[] };
    assert.equal(defaults.daily.length, 28);
  });
});

describe("admin cookie writes are same-origin only (ENG-1066)", () => {
  it("refuses a cookie-authenticated admin write from a sibling origin, cross-site, or with no same-origin signal", async () => {
    const { service, adminCookie } = await setup();
    // PoC A3: a sibling Origin with the admin cookie used to create invites and pause the service.
    const sibling = await service.request("POST", "/admin/invites", { headers: { cookie: adminCookie, origin: "https://admin.directionallylocal.com.evil.example" }, body: { count: 1 } });
    assert.equal(sibling.status, 403);
    assert.equal(await errorCode(sibling), "forbidden_origin");
    const paused = await service.request("POST", "/admin/pause", { headers: { cookie: adminCookie, origin: "https://evil.example" }, body: {} });
    assert.equal(paused.status, 403);
    assert.equal(await errorCode(paused), "forbidden_origin");
    const crossSite = await service.request("POST", "/admin/invites", { headers: { cookie: adminCookie, origin: "null", "sec-fetch-site": "cross-site" }, body: { count: 1 } });
    assert.equal(crossSite.status, 403);
    const noSignal = await service.request("POST", "/admin/invites", { headers: { cookie: adminCookie, origin: "" }, body: { count: 1 } });
    assert.equal(noSignal.status, 403);
    // Nothing was created or paused by the refused calls.
    const listed = (await (await service.request("GET", "/admin/invites", { headers: { cookie: adminCookie } })).json()) as { invites: unknown[] };
    assert.equal(listed.invites.length, 1, "only the setup invite exists");
    assert.equal(((await (await service.request("GET", "/admin/spend", { headers: { cookie: adminCookie } })).json()) as { paused: boolean }).paused, false);
    // Reads with the cookie still work from anywhere, and a same-origin write goes through.
    assert.equal((await service.request("GET", "/admin/people", { headers: { cookie: adminCookie, origin: "https://evil.example" } })).status, 200);
    const same = await service.request("POST", "/admin/invites", { headers: { cookie: adminCookie, origin: "https://free.test" }, body: { count: 1 } });
    assert.equal(same.status, 201, await same.clone().text());
    // A script's bearer token (POST /admin/session) has no Origin and is not a cookie request.
    const admin = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const { access_token } = (await (await service.request("POST", "/admin/session", { body: { refresh_token: admin.refresh_token } })).json()) as { access_token: string };
    const bearer = await service.request("POST", "/admin/invites", { token: access_token, body: { count: 1 } });
    assert.equal(bearer.status, 201, await bearer.clone().text());
  });
});
