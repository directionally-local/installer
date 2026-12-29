import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { base64urlEncode } from "../../shared/src/auth.js";
import { ADMIN_ID, createService, errorCode } from "./harness.js";

describe("tokens", () => {
  it("rotates refresh tokens: the new one works, the old one doesn't", async () => {
    const service = await createService();
    const first = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const refreshed = await service.request("POST", "/v1/token/refresh", { body: { refresh_token: first.refresh_token } });
    assert.equal(refreshed.status, 200);
    const second = (await refreshed.json()) as typeof first;
    assert.notEqual(second.refresh_token, first.refresh_token);
    assert.equal(second.token_type, "Bearer");
    assert.equal((await service.request("GET", "/v1/me", { token: second.access_token })).status, 200);

    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: second.refresh_token } })).status, 200);
  });

  it("lets a second session of the same sign-in refresh with the old token for a few minutes", async () => {
    const service = await createService();
    const first = await service.signIn({ id: ADMIN_ID, login: "owner" });
    // Session A rotates; session B still holds the old token and refreshes 2.5 minutes later.
    const a = (await (await service.request("POST", "/v1/token/refresh", { body: { refresh_token: first.refresh_token } })).json()) as typeof first;
    service.clock.now += 150_000;
    const late = await service.request("POST", "/v1/token/refresh", { body: { refresh_token: first.refresh_token } });
    assert.equal(late.status, 200, "the slower session isn't signed out");
    const b = (await late.json()) as typeof first;
    assert.notEqual(b.refresh_token, a.refresh_token);
    // Both sessions keep working.
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: a.refresh_token } })).status, 200);
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: b.refresh_token } })).status, 200);
  });

  it("revokes the whole family when a rotated token is replayed later", async () => {
    const service = await createService();
    const first = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const second = (await (await service.request("POST", "/v1/token/refresh", { body: { refresh_token: first.refresh_token } })).json()) as typeof first;
    service.clock.now += 6 * 60_000;
    const replay = await service.request("POST", "/v1/token/refresh", { body: { refresh_token: first.refresh_token } });
    assert.equal(replay.status, 401);
    assert.equal(await errorCode(replay), "invalid_grant");
    assert.equal((await service.request("POST", "/v1/token/refresh", { body: { refresh_token: second.refresh_token } })).status, 401, "theft detected: the family is gone");
    assert.equal((await service.request("GET", "/v1/me", { token: second.access_token })).status, 401, "the family's live access tokens end too (ENG-1064)");
  });

  it("AuthObject.rotate only reports a reuse when the caller opts in (old Workers get undefined)", async () => {
    const service = await createService();
    const { REFRESH_REUSE_GRACE_MS } = await import("../src/auth-object.js");
    const auth = service.namespaces.AUTH!.getByName("auth") as {
      issueSession(identity: { githubId: number; login: string }, now: number): Promise<{ refreshToken: string; family: string }>;
      familyOf(token: string, now?: number): Promise<{ family: string; githubId: number; usedAt: number | null } | undefined>;
      rotate(token: string, now: number, opts?: { reportReuse?: boolean }): Promise<{ reused?: true; family: string; githubId: number; refreshToken?: string } | undefined>;
    };
    const now = service.clock.now;
    const pastGrace = now + REFRESH_REUSE_GRACE_MS + 60_000;

    // Normal path is unchanged: a new token in the same family.
    const first = await auth.issueSession({ githubId: ADMIN_ID, login: "owner" }, now);
    const normal = await auth.rotate(first.refreshToken, now);
    assert.equal(normal?.family, first.family);
    assert.ok(normal?.refreshToken && normal.refreshToken !== first.refreshToken, "normal path returns a new token");
    assert.equal(normal?.reused, undefined);

    // Default call and opts without reportReuse: the family is deleted, the caller gets undefined.
    for (const opts of [undefined, {}, { reportReuse: false }]) {
      const session = await auth.issueSession({ githubId: ADMIN_ID, login: "owner" }, now);
      await auth.rotate(session.refreshToken, now);
      assert.equal(await auth.rotate(session.refreshToken, pastGrace, opts), undefined, `replay with ${JSON.stringify(opts)}`);
      assert.equal(await auth.familyOf(session.refreshToken), undefined, "the family is still deleted");
    }

    // reportReuse: true returns the reuse object with the deleted family and its githubId.
    const session = await auth.issueSession({ githubId: ADMIN_ID, login: "owner" }, now);
    await auth.rotate(session.refreshToken, now);
    const reused = await auth.rotate(session.refreshToken, pastGrace, { reportReuse: true });
    assert.deepEqual(reused, { reused: true, family: session.family, githubId: ADMIN_ID });
    assert.equal(await auth.familyOf(session.refreshToken), undefined, "the family is deleted");

    // Inside the grace window, a replay gives a new token on the same family, opts or not.
    const grace = await auth.issueSession({ githubId: ADMIN_ID, login: "owner" }, now);
    await auth.rotate(grace.refreshToken, now);
    const withinGrace = await auth.rotate(grace.refreshToken, now + 60_000, { reportReuse: true });
    assert.equal(withinGrace?.family, grace.family);
    assert.ok(withinGrace?.refreshToken && withinGrace.refreshToken !== grace.refreshToken);
    assert.equal(withinGrace?.reused, undefined);
  });

  it("expires refresh tokens after 30 days and access tokens after an hour", async () => {
    const service = await createService();
    const tokens = await service.signIn({ id: ADMIN_ID, login: "owner" });
    service.clock.now += 3600_000 + 31_000;
    const expired = await service.request("GET", "/v1/me", { token: tokens.access_token });
    assert.equal(expired.status, 401);
    assert.equal(await errorCode(expired), "invalid_token");
    service.clock.now += 30 * 86_400_000;
    assert.equal(await errorCode(await service.request("POST", "/v1/token/refresh", { body: { refresh_token: tokens.refresh_token } })), "invalid_grant");
  });

  it("rejects tampered, unsigned and foreign tokens", async () => {
    const service = await createService({ DEEPINFRA_API_KEY: "sk-di-test", DEEPINFRA_STATUS: "on" });
    const { access_token } = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const [header, payload] = access_token.split(".") as [string, string, string];
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    const forged = base64urlEncode(new TextEncoder().encode(JSON.stringify({ ...claims, sub: "999" })));
    const none = base64urlEncode(new TextEncoder().encode(JSON.stringify({ alg: "none", typ: "JWT" })));
    for (const token of [`${header}.${forged}.${access_token.split(".")[2]}`, `${none}.${payload}.`, "garbage"]) {
      const response = await service.request("GET", "/v1/me", { token });
      assert.equal(response.status, 401);
      assert.equal(await errorCode(response), "invalid_token");
    }
    const other = await createService({ TOKEN_SIGNING_KEY: "another-key-another-key-another-key-0000" });
    assert.equal((await other.request("GET", "/v1/me", { token: access_token })).status, 401);
  });
});

describe("account", () => {
  it("returns the allowance and every free model", async () => {
    const service = await createService({ DEEPINFRA_API_KEY: "sk-di-test", DEEPINFRA_STATUS: "on" });
    const { access_token } = await service.signIn({ id: ADMIN_ID, login: "owner" });
    const response = await service.request("GET", "/v1/me", { token: access_token });
    const body = (await response.json()) as { login: string; githubId: number; allowance: Record<string, unknown>; models: string[] };
    assert.equal(body.login, "owner");
    assert.equal(body.githubId, ADMIN_ID);
    assert.equal(body.allowance.tokensPerWeek, 50_000_000);
    assert.equal(body.allowance.usedThisWeek, 0);
    assert.equal(body.allowance.remaining, 50_000_000);
    assert.equal(body.allowance.resetsAt, "2026-11-09T00:00:00.000Z");
    assert.deepEqual(body.models, ["gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra", "deepseek/deepseek-v4.1-flash-1214", "moonshotai/kimi-k3.1-pro", "z-ai/glm-5.3-flash", "tencent/hy4.1-flash"]);

    const models = (await (await service.request("GET", "/v1/models", { token: access_token })).json()) as { object: string; data: Array<{ id: string; object: string }> };
    assert.equal(models.object, "list");
    assert.deepEqual(models.data.map((model) => [model.id, model.object]), [
      ["gpt-6-luna", "model"],
      ["gpt-6.1-sol", "model"],
      ["gpt-6-astra", "model"],
      ["deepseek/deepseek-v4.1-flash-1214", "model"],
      ["moonshotai/kimi-k3.1-pro", "model"],
      ["z-ai/glm-5.3-flash", "model"],
      ["tencent/hy4.1-flash", "model"],
    ]);
  });
});
