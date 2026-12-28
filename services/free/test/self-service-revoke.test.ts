import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, errorCode, MODEL, type Service, type Tokens } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

async function world(): Promise<{ service: Service; alice: Tokens }> {
  const service = await createService({ OPEN_ADMISSION: "true", DL_ONLY: "false", PAID_PLANS: "true" });
  const admin = await adminCookie(service);
  const alice = await service.signIn({ id: 100, login: "alice" });
  await service.request("POST", "/admin/people/100/level", { headers: { cookie: admin }, body: { level: "full" } });
  return { service, alice };
}

async function webSession(service: Service, user: { id: number; login: string; email?: string }): Promise<string> {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/signin");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", { body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER }, headers: DL });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { token: string }).token;
}

const me = (service: Service, token: string) => service.request("GET", "/v1/me", { token });
const refresh = (service: Service, refreshToken: string) => service.request("POST", "/v1/token/refresh", { body: { refresh_token: refreshToken } });
const accountPage = (service: Service, token: string) => service.request("GET", "/web/account", { token, headers: DL });

describe("self-service sign-out everywhere and key revocation", () => {
  it("signs out every other session, keeping the current web session", async () => {
    const { service, alice } = await world();
    const laptop = await service.signIn({ id: 100, login: "alice" });
    const web1 = await webSession(service, { id: 100, login: "alice", email: "alice@example.com" });
    const web2 = await webSession(service, { id: 100, login: "alice", email: "alice@example.com" });

    const response = await service.request("POST", "/web/account/sessions/revoke", { token: web1, headers: DL, body: { keepCurrent: true } });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { revoked: true, sessions: 3, keptCurrent: true });

    assert.equal((await accountPage(service, web1)).status, 200);
    assert.equal(await errorCode(await accountPage(service, web2)), "invalid_token");
    for (const tokens of [alice, laptop]) {
      assert.equal(await errorCode(await me(service, tokens.access_token)), "invalid_token");
      assert.equal(await errorCode(await refresh(service, tokens.refresh_token)), "invalid_grant");
    }

    const again = await service.signIn({ id: 100, login: "alice" });
    assert.equal((await me(service, again.access_token)).status, 200);
    const web3 = await webSession(service, { id: 100, login: "alice", email: "alice@example.com" });
    assert.equal((await accountPage(service, web3)).status, 200);
  });

  it("signs out everywhere including the current session when keepCurrent is not set", async () => {
    const { service, alice } = await world();
    // End the CLI session the setup signed in, so only the two web sessions remain.
    assert.equal((await service.request("POST", "/v1/token/revoke", { token: alice.access_token, body: { refresh_token: alice.refresh_token } })).status, 200);
    const web1 = await webSession(service, { id: 100, login: "alice", email: "alice@example.com" });
    const web2 = await webSession(service, { id: 100, login: "alice", email: "alice@example.com" });

    const response = await service.request("POST", "/web/account/sessions/revoke", { token: web1, headers: DL, body: {} });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { revoked: true, sessions: 2, keptCurrent: false });

    assert.equal(await errorCode(await accountPage(service, web1)), "invalid_token");
    assert.equal(await errorCode(await accountPage(service, web2)), "invalid_token");
  });

  it("refuses a bad keepCurrent and needs a signed-in web session", async () => {
    const { service } = await world();
    assert.equal((await service.request("POST", "/web/account/sessions/revoke", { headers: DL, body: {} })).status, 401);
    const web1 = await webSession(service, { id: 100, login: "alice", email: "alice@example.com" });
    const bad = await service.request("POST", "/web/account/sessions/revoke", { token: web1, headers: DL, body: { keepCurrent: "yes" } });
    assert.equal(bad.status, 400);
    assert.equal(await errorCode(bad), "invalid_request");
  });

  it("revokes every API key of the account", async () => {
    const { service, alice } = await world();
    const web = await webSession(service, { id: 100, login: "alice", email: "alice@example.com" });

    const server = await service.request("POST", "/v1/keys", { token: alice.access_token, body: { name: "box" } });
    assert.equal(server.status, 201, await server.clone().text());
    const serverKey = ((await server.json()) as { key: string; id: string }).key;
    const tool = await service.request("POST", "/v1/keys", { token: alice.access_token, body: { name: "cursor", kind: "tool" } });
    assert.equal(tool.status, 201, await tool.clone().text());

    const response = await service.request("POST", "/web/account/keys/revoke-all", { token: web, headers: DL });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { revoked: 2 });

    const listed = (await (await service.request("GET", "/v1/keys", { token: alice.access_token })).json()) as { keys: unknown[] };
    assert.deepEqual(listed.keys, []);
    const refused = await service.request("POST", "/v1/chat/completions", { token: serverKey, body: { model: MODEL, messages: [] } });
    assert.equal(refused.status, 401);
    assert.equal(await errorCode(refused), "invalid_key");
    assert.equal((await accountPage(service, web)).status, 200);
  });

  it("admin revoke-tokens also ends the account's web sessions", async () => {
    const { service } = await world();
    const web = await webSession(service, { id: 100, login: "alice", email: "alice@example.com" });
    const response = await service.request("POST", "/admin/people/100/revoke-tokens", { headers: { cookie: await adminCookie(service) } });
    assert.equal(response.status, 200, await response.clone().text());
    const page = await accountPage(service, web);
    assert.equal(page.status, 401);
    assert.equal(await errorCode(page), "invalid_token");
  });
});
