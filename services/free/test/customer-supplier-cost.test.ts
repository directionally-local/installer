import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, MODEL, type Service } from "./harness.js";
import { adminCookie } from "./admin-web.js";

const DAY = 86_400_000;
const SINCE = Date.parse("2026-12-12T00:00:00Z");
const UNTIL = SINCE + 7 * DAY;
function seed(service: Service, values: { account?: number; admin?: number; paid?: number; upstream?: string; model?: string; at?: number; credit?: number; status?: string; prompt?: number } = {}) {
  service.directory().ctx.storage.sql.exec(
    `INSERT INTO requests (github_id, is_admin, at, model, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, credit_usd, status, paid, upstream)
     VALUES (?, ?, ?, ?, ?, 50, 10, 0, 999, ?, ?, ?, ?)`,
    values.account ?? 100, values.admin ?? 0, values.at ?? SINCE, values.model ?? MODEL,
    values.prompt ?? 100, values.credit ?? 0.25, values.status ?? "ok", values.paid ?? 0, values.upstream ?? "openrelay",
  );
}
async function report(service: Service, query = `since=${SINCE}&until=${UNTIL}`) {
  service.clock.now = UNTIL + DAY;
  return service.request("GET", `/admin/customer-supplier-cost.json?${query}`, { headers: { cookie: await adminCookie(service) } });
}
type Report = ReturnType<typeof import("../src/customer-supplier-cost.js").customerSupplierCost> & { coverage: { pruned: { requests: number } } };
async function body(service: Service) {
  const response = await report(service);
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as Report;
}

describe("customer supplier cost read", () => {
  it("includes free + paid and historic providers; excludes admins, internal, OpenAI and bookkeeping without leaking identities", async () => {
    const service = await createService();
    const sql = service.directory().ctx.storage.sql;
    sql.exec("INSERT INTO internal_accounts (account, name, created_at, created_by) VALUES (424242, 'private-internal-fixture-name', 0, ?)", ADMIN_ID);
    seed(service); // Free, supplier price differs from allowance price 999.
    seed(service, { paid: 1, credit: 0.5 });
    seed(service, { upstream: "liquid", model: "moonshot/kimi", credit: 0.75 });
    seed(service, { upstream: "deepinfra", credit: 1 });
    seed(service, { upstream: "fireworks", credit: 2 });
    seed(service, { upstream: "autoloops", credit: 3 });
    seed(service, { upstream: "luminal", credit: 4 });
    seed(service, { upstream: "openrouter", model: "deepseek/legacy", credit: 5 });
    seed(service, { admin: 1, credit: 100 });
    seed(service, { account: ADMIN_ID, credit: 100 }); // Configured admin, stale row flag.
    seed(service, { account: 424242, credit: 100 });
    seed(service, { upstream: "openai", credit: 100 });
    seed(service, { upstream: "openrouter", model: "openai/gpt-6.1-sol", credit: 100 });
    seed(service, { upstream: "model:deepseek", credit: 100 });
    // The weekly provider ledger and model bookkeeping are not additional request charges.
    sql.exec("INSERT INTO provider_person_weeks (week_start, provider, github_id, usd) VALUES (?, 'model:deepseek', 100, 1000)", SINCE);
    const result = await body(service);
    assert.equal(result.totals.creditUsd, 16.5);
    assert.equal(result.totals.requests, 8);
    assert.equal(result.totals.promptTokens, 800);
    assert.equal(result.totals.cachedTokens, 400);
    assert.equal(result.totals.completionTokens, 80);
    assert.equal(result.rows.find((r) => r.upstream === "openrelay")?.requests, 2);
    assert.equal(result.rows.reduce((n, r) => n + r.creditUsd, 0), result.totals.creditUsd);
    assert.equal(result.basis, "recorded_supplier_ledger_not_vendor_invoice");
    const serialized = JSON.stringify(result);
    for (const field of ["githubId", "github_id", "login", "prompt\"", "private-internal-fixture-name", "424242"]) assert.ok(!serialized.includes(field), field);
  });

  it("uses half-open exact windows, groups day/provider/model, and keeps zero-credit failures", async () => {
    const service = await createService();
    seed(service, { at: SINCE - 1, credit: 100 });
    seed(service, { at: SINCE, credit: 1 });
    seed(service, { at: SINCE + DAY, credit: 2, model: "different/model" });
    seed(service, { at: UNTIL - 1, credit: 0, status: "upstream_error", prompt: 0 });
    seed(service, { at: UNTIL, credit: 100 });
    const result = await body(service);
    assert.equal(result.totals.requests, 3);
    assert.equal(result.totals.ok, 2);
    assert.equal(result.totals.errors, 1);
    assert.equal(result.totals.creditUsd, 3);
    assert.deepEqual(result.rows.map((r) => r.day), ["2026-12-12", "2026-12-13", "2026-12-18"]);
    assert.equal(result.rows[2]?.creditUsd, 0);
    assert.equal(result.rows[2]?.zeroCreditTokenRows, 1);
  });

  it("reports missing raw days/partial days against retained customer counts, never reconstructs or treats absence as zero spend", async () => {
    const service = await createService();
    seed(service, { at: SINCE + DAY });
    const sql = service.directory().ctx.storage.sql;
    for (const day of [SINCE / DAY, SINCE / DAY + 1]) {
      sql.exec("INSERT INTO person_daily (day, github_id, is_admin, requests, prompt_tokens, cached_tokens, completion_tokens, charged_tokens, cost_usd, errors) VALUES (?, 100, 0, 2, 0, 0, 0, 0, 0, 0)", day);
    }
    sql.exec("INSERT INTO settings (key, value) VALUES ('raw_log:pruned', ?)", JSON.stringify({ at: UNTIL, requests: 3, events: 0 }));
    const result = await body(service);
    assert.equal(result.coverage.earliestRetainedRequestAt, new Date(SINCE + DAY).toISOString());
    assert.deepEqual(result.coverage.daysWithMissingRawRequests, [
      { day: "2026-12-12", rawRequests: 0, rollupRequests: 2, missingRequests: 2 },
      { day: "2026-12-13", rawRequests: 1, rollupRequests: 2, missingRequests: 1 },
    ]);
    assert.ok(result.coverage.daysWithoutCustomerRows.includes("2026-12-12"));
    assert.equal(result.coverage.pruned.requests, 3);
    assert.equal(result.coverage.reconstructed, false);
    assert.equal(result.coverage.archives, "not_inspected_by_this_endpoint");
    assert.equal(result.totals.requests, 1);
  });

  it("requires an admin browser session and validates the bounded window", async () => {
    const service = await createService({ OPEN_ADMISSION: "true" });
    const token = (await service.signIn({ id: 100, login: "customer" })).access_token;
    const path = `/admin/customer-supplier-cost.json?since=${SINCE}&until=${UNTIL}`;
    assert.equal((await service.request("GET", path)).status, 401);
    assert.equal((await service.request("GET", path, { token })).status, 401);
    for (const query of ["", `since=&until=${UNTIL}`, `since=-1&until=${UNTIL}`, `since=${UNTIL}&until=${SINCE}`, `since=${SINCE + 0.5}&until=${UNTIL}`, `since=${SINCE}&until=${SINCE + 61 * DAY}`, `since=${SINCE}&until=999999999999999999`]) {
      assert.equal((await report(service, query)).status, 400, query);
    }
    const empty = await body(service);
    assert.equal(empty.totals.creditUsd, 0);
    assert.equal(empty.coverage.earliestRetainedRequestAt, null);
  });
});
