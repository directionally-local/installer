import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService, type Service } from "./harness.js";
import { DL, PAID_VARS, PAGE_STATE, TEST_PKCE_VERIFIER, githubRoundTrip, type SessionResponse } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";

/**
 * ENG-697: the optional "How did you hear about dl?" sign-up question.
 * POST /web/account/heard-from records the answer once (first answer wins; "skipped" counts),
 * GET /web/account carries it as heardFrom, and admins read it from /admin/people and
 * /admin/people/:id. It never touches the plan, tokens or keys.
 */

const KEYS = { OPENAI_API_KEY: "sk_test_dummy", OPENRELAY_API_KEY: "sk_test_dummy", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
const NOW = Date.UTC(2026, 11, 16, 10);

async function world(vars: Record<string, string> = {}): Promise<Service> {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", FREE_PLAN: "on", ...vars }, { userEmail: true, email: true });
  service.clock.now = NOW;
  return service;
}

/** GitHub sign-in on the website: the account, its web session token and the account number. */
async function signIn(service: Service, user: { id: number; login: string }) {
  const fragment = await githubRoundTrip(service, user);
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", {
    body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER },
    headers: DL,
  });
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as SessionResponse;
  const account = Number(JSON.parse(Buffer.from(body.token.split(".")[1]!, "base64url").toString()).sub);
  return { account, token: body.token, body };
}

const me = async (service: Service, token: string) => (await (await service.request("GET", "/web/account", { token, headers: DL })).json()) as Record<string, any>;
const answer = (service: Service, token: string, body: Record<string, unknown>) => service.request("POST", "/web/account/heard-from", { token, body, headers: DL });

describe("ENG-697: the optional 'How did you hear about dl?' answer", () => {
  it("starts null, stores the first answer with its time, and shows it on /web/account", async () => {
    const service = await world();
    const { account, token, body } = await signIn(service, { id: 69701, login: "heard-one" });
    assert.equal(body.account.heardFrom, null, "a fresh account hasn't answered");
    assert.equal((await me(service, token)).heardFrom, null);

    const saved = await answer(service, token, { heardFrom: "Reddit" });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.deepEqual(await saved.json(), { ok: true, heardFrom: "reddit", heardFromText: null });

    const person = (await service.directory().getPerson(account)) as unknown as { heard_from: string | null; heard_from_text: string | null; heard_from_at: number | null };
    assert.equal(person.heard_from, "reddit");
    assert.equal(person.heard_from_text, null);
    assert.equal(person.heard_from_at, NOW);
    assert.equal((await me(service, token)).heardFrom, "reddit");
  });

  it("keeps the first answer: a second POST changes nothing", async () => {
    const service = await world();
    const { token } = await signIn(service, { id: 69702, login: "heard-two" });
    assert.equal((await answer(service, token, { heardFrom: "skipped" })).status, 200);
    const again = await answer(service, token, { heardFrom: "friend", heardFromText: "ignored" });
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal((await me(service, token)).heardFrom, "skipped");
  });

  it("stores 'other' free text (1-100 chars) and rejects a missing, empty or overlong text", async () => {
    const service = await world();
    const a = await signIn(service, { id: 69703, login: "heard-other" });
    assert.equal((await answer(service, a.token, { heardFrom: "other" })).status, 400);
    assert.equal((await answer(service, a.token, { heardFrom: "other", heardFromText: "   " })).status, 400);
    assert.equal((await answer(service, a.token, { heardFrom: "other", heardFromText: "x".repeat(101) })).status, 400);
    assert.equal((await me(service, a.token)).heardFrom, null, "refused calls store nothing");

    const ok = await answer(service, a.token, { heardFrom: "other", heardFromText: `  ${"x".repeat(100)}  ` });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal((await me(service, a.token)).heardFrom, "other");
    const person = (await service.directory().getPerson(a.account)) as unknown as { heard_from_text: string | null };
    assert.equal(person.heard_from_text, "x".repeat(100), "trimmed and capped at 100");
  });

  it("ignores free text for a fixed choice and refuses an unknown answer", async () => {
    const service = await world();
    const { account, token } = await signIn(service, { id: 69704, login: "heard-four" });
    assert.equal((await answer(service, token, { heardFrom: "tiktok" })).status, 400);
    assert.equal((await answer(service, token, {})).status, 400);
    const ok = await answer(service, token, { heardFrom: "producthunt", heardFromText: "should not be stored" });
    assert.equal(ok.status, 200, await ok.clone().text());
    const rows = (await (await service.request("GET", "/admin/people", { headers: { cookie: await adminCookie(service) } })).json()) as { people: Array<Record<string, any>> };
    const row = rows.people.find((p) => p.githubId === account);
    assert.equal(row?.heardFrom, "producthunt");
    assert.equal(row?.heardFromText, null);
  });

  it("returns heardFrom, heardFromText and heardFromAt from /admin/people and /admin/people/:id", async () => {
    const service = await world();
    const { account, token } = await signIn(service, { id: 69705, login: "heard-admin" });
    assert.equal((await answer(service, token, { heardFrom: "other", heardFromText: "a conference" })).status, 200);

    const admin = { cookie: await adminCookie(service) };
    const list = (await (await service.request("GET", "/admin/people", { headers: admin })).json()) as { people: Array<Record<string, any>> };
    const row = list.people.find((p) => p.githubId === account);
    assert.equal(row?.heardFrom, "other");
    assert.equal(row?.heardFromText, "a conference");
    assert.equal(row?.heardFromAt, new Date(NOW).toISOString());

    const detail = (await (await service.request("GET", `/admin/people/${account}`, { headers: admin })).json()) as Record<string, any>;
    assert.equal(detail.heardFrom, "other");
    assert.equal(detail.heardFromText, "a conference");
    assert.equal(detail.heardFromAt, new Date(NOW).toISOString());
  });

  it("needs a signed-in session", async () => {
    const service = await world();
    const response = await service.request("POST", "/web/account/heard-from", { body: { heardFrom: "x" }, headers: DL });
    assert.equal(response.status, 401);
  });
});
