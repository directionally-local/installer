import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createService } from "./harness.js";
import { DL, githubRoundTrip, PAGE_STATE, PAID_VARS, TEST_PKCE_VERIFIER } from "./paid-fixtures.js";

/**
 * ENG-477 / ENG-549: dl.new's sign-in pages use the account OAuth flow (`/web/auth/github` →
 * `/device/callback` → `POST /web/auth/github/session`), not the `/web/signin` device flow the
 * other sign-up tests drive. The page sends its first-touch campaign and source in the session
 * body; a new Free account must store them. A sign-in with no tags stores nothing.
 *
 * The person row of a web account is keyed by the account number the token names (paid accounts
 * are identified by `identities`, not by `people.github_id`).
 */

const KEYS = { OPENAI_API_KEY: "sk-openai-test", OPENRELAY_API_KEY: "sk-openrelay", OPENRELAY_STATUS: "on", DL_ONLY: "false", SPEED_PROBES: "false" };
const NOW = Date.UTC(2026, 11, 10, 10);
const CAMPAIGN = { source: "lucentcode", medium: "partner", campaign: "lucentcode", ref: "" };

async function world() {
  const service = await createService({ ...PAID_VARS, ...KEYS, PAID_PLANS: "true", FREE_PLAN: "on" }, { userEmail: true, email: true });
  service.clock.now = NOW;
  return service;
}

/** The account OAuth round trip, then the page's session POST with `extra` fields. */
async function signUp(service: Awaited<ReturnType<typeof world>>, user: { id: number; login: string }, extra: Record<string, unknown> = {}) {
  const fragment = await githubRoundTrip(service, user, "https://dl.new/account");
  assert.match(fragment, /^signin=/);
  const response = await service.request("POST", "/web/auth/github/session", {
    body: { code: fragment.slice("signin=".length), state: PAGE_STATE, code_verifier: TEST_PKCE_VERIFIER, ...extra },
    headers: DL,
  });
  assert.equal(response.status, 200, await response.clone().text());
  const token = ((await response.json()) as { token: string }).token;
  const sub = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub as string;
  const person = (await service.directory().getPerson(Number(sub))) as unknown as { signup_source: string | null; signup_campaign: string | null } | undefined;
  assert.ok(person, "the session's account has a person row");
  return person;
}

describe("the account-flow session route keeps a sign-up's first touch (ENG-477, ENG-549)", () => {
  it("stores the campaign and source sent with the hand-in", async () => {
    const service = await world();
    const person = await signUp(service, { id: 987654321, login: "session-campaign" }, { campaign: CAMPAIGN, source: "lucentcode" });
    assert.equal(person.signup_source, "lucentcode");
    assert.equal(person.signup_campaign, "lucentcode");
  });

  it("stores the page's plain source when the link had no tags", async () => {
    const service = await world();
    const person = await signUp(service, { id: 987654322, login: "session-direct" }, { source: "direct" });
    assert.equal(person.signup_source, "direct");
    assert.equal(person.signup_campaign, null);
  });

  it("stores neither when the session body carries no tags", async () => {
    const service = await world();
    const person = await signUp(service, { id: 987654323, login: "session-bare" });
    assert.equal(person.signup_source, null);
    assert.equal(person.signup_campaign, null);
  });
});
