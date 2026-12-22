import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, NOW, createService, errorCode, type Service } from "./harness.js";
import { DL, FakeStripe, PAID_VARS, emailSignIn } from "./paid-fixtures.js";
import { adminCookie } from "./admin-web.js";
import { accountIdOf, parseAccountId, PAID_ACCOUNT_BASE } from "../src/accounts.js";
import { ULTRAFAST_MODEL } from "../src/models.js";

/**
 * ENG-340: GET /admin/account?id=acct_... — one account's dl.new/usage view plus its last 50
 * requests. Read-only, admins only, keyed by acct_ id so card-only accounts work.
 */

const world = async () =>
  createService(
    { ...PAID_VARS, PAID_PLANS: "true", FIREWORKS_API_KEY: "fw_test", SPEED_PROBES: "false" },
    { userEmail: true, email: true },
  );

interface AccountRequestRow {
  at: string;
  harness: string | null;
  model: string;
  upstream: string;
  status: string;
  upstreamOutcome: string | null;
  upstreamStatus: number | null;
  failover: boolean;
  countedTokens: number;
}

interface AccountView {
  accountId: string;
  usage: Record<string, any>;
  requests: AccountRequestRow[];
}

function seed(
  service: Service,
  rows: Array<{
    githubId: number;
    at: number;
    harness?: string | null;
    model?: string;
    upstream?: string;
    status?: string;
    upstreamOutcome?: string | null;
    upstreamStatus?: number | null;
    failover?: number;
    chargedTokens?: number;
  }>,
): void {
  for (const row of rows) {
    service.directory().ctx.storage.sql.exec(
      `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, cached_tokens, completion_tokens, ttft_ms, latency_ms, charged_tokens, cost_usd, status, upstream, failover, harness, upstream_outcome, upstream_status)
       VALUES (?, 0, ?, ?, 1000, 0, 100, NULL, NULL, ?, 0, ?, ?, ?, ?, ?, ?)`,
      row.githubId,
      row.at,
      row.model ?? ULTRAFAST_MODEL,
      row.chargedTokens ?? 100,
      row.status ?? "ok",
      row.upstream ?? "fireworks",
      row.failover ?? 0,
      row.harness ?? null,
      row.upstreamOutcome ?? null,
      row.upstreamStatus ?? null,
    );
  }
}

describe("GET /admin/account", () => {
  it("returns a card-only Fast account's usage and its newest request", async () => {
    const service = await world();
    const stripe = new FakeStripe(service);
    const checkout = await service.request("POST", "/web/checkout/plan", { body: { plan: "fast60" }, headers: DL });
    assert.equal(checkout.status, 200, await checkout.clone().text());
    const { sessionId } = (await checkout.json()) as { sessionId: string };
    const session = stripe.pay(sessionId, "fast@example.com");
    const signedIn = await emailSignIn(service, "fast@example.com", session.id);
    const accountNumber = parseAccountId(signedIn.account.accountId);
    assert.ok(accountNumber !== undefined && accountNumber >= PAID_ACCOUNT_BASE, "card-only account number is a paid account number");

    const made = await service.request("POST", "/web/api-keys", { token: signedIn.token, body: { name: "cc" }, headers: DL });
    assert.equal(made.status, 201, await made.clone().text());
    const key = (await made.json()) as { key: string };
    const chat = await service.request("POST", "/v1/chat/completions", {
      token: key.key,
      ip: "10.99.0.1",
      headers: { "user-agent": "opencode/1.2" },
      body: { model: ULTRAFAST_MODEL, messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(chat.status, 200, await chat.clone().text());

    const admin = { headers: { cookie: await adminCookie(service) } };
    const response = await service.request("GET", `/admin/account?id=${signedIn.account.accountId}`, admin);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as AccountView;
    assert.equal(body.accountId, signedIn.account.accountId);
    assert.equal(body.usage.plan, "fast60");
    assert.ok(body.usage.models.some((model: any) => model.model === ULTRAFAST_MODEL), "usage.models includes the Ultra Fast model");

    const own = (await (await service.request("GET", "/web/usage", { token: signedIn.token, headers: DL })).json()) as Record<string, any>;
    assert.equal(body.usage.totals.requests, own.totals.requests);
    assert.equal(body.usage.totals.countedTokens, own.totals.countedTokens);
    assert.equal(body.usage.totals.realTokens, own.totals.realTokens);

    const charged = (service.directory().ctx.storage.sql
      .exec("SELECT SUM(charged_tokens) AS total FROM requests WHERE github_id = ?", accountNumber)
      .toArray()[0] as { total: number }).total;
    assert.equal(body.requests.length, 1);
    const row = body.requests[0]!;
    assert.equal(row.at, new Date(NOW).toISOString());
    assert.equal(row.harness, "tool:opencode");
    assert.equal(row.model, ULTRAFAST_MODEL);
    assert.equal(row.upstream, "fireworks");
    assert.equal(row.status, "ok");
    assert.equal(row.countedTokens, charged);
    assert.ok(row.countedTokens > 0);
    assert.equal(typeof row.failover, "boolean");
  });

  it("caps the request list at the last 50, newest first", async () => {
    const service = await world();
    const account = 777;
    seed(
      service,
      Array.from({ length: 55 }, (_, index) => ({
        githubId: account,
        at: NOW - index * 1_000,
        harness: "opencode",
        chargedTokens: index + 1,
      })),
    );
    const admin = { headers: { cookie: await adminCookie(service) } };
    const response = await service.request("GET", `/admin/account?id=${accountIdOf(account)}`, admin);
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as AccountView;
    assert.equal(body.requests.length, 50);
    assert.equal(body.requests[0]!.at, new Date(NOW).toISOString());
    assert.equal(body.requests[49]!.at, new Date(NOW - 49_000).toISOString());
    assert.deepEqual(
      body.requests.map((row) => row.countedTokens),
      Array.from({ length: 50 }, (_, index) => index + 1),
    );
  });

  it("refuses non-admins, non-GET, and bad or missing ids", async () => {
    const service = await world();
    const admin = { headers: { cookie: await adminCookie(service) } };
    const user = (await service.signIn({ id: 4242, login: "someone" })).access_token;

    assert.equal((await service.request("GET", `/admin/account?id=${accountIdOf(4242)}`)).status, 401);
    const nonAdmin = await service.request("GET", `/admin/account?id=${accountIdOf(4242)}`, { token: user });
    assert.ok(nonAdmin.status === 401 || nonAdmin.status === 403, `non-admin got ${nonAdmin.status}`);
    assert.notEqual(nonAdmin.status, 200);

    assert.equal((await service.request("POST", `/admin/account?id=${accountIdOf(4242)}`, { ...admin, body: {} })).status, 405);

    for (const query of ["", "?id=", "?id=acct_", "?id=12345", "?id=nope"]) {
      const response = await service.request("GET", `/admin/account${query}`, admin);
      assert.equal(response.status, 400, `${query} should be 400`);
      assert.equal(await errorCode(response), "invalid_request", `${query} should be invalid_request`);
    }
  });
});
