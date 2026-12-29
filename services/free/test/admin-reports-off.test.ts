import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_ID, createService, errorCode } from "./harness.js";
import { adminCookie } from "./admin-web.js";

/** ENG-1180: adminReportsOff refuses the heavy admin report reads before any Directory DO work. */
describe("admin reports refuse switch", () => {
  it("answers 503 admin_reports_off for heavy reports while control stays up", async () => {
    const service = await createService();
    await service.signIn({ id: ADMIN_ID, login: "owner" });
    const cookie = await adminCookie(service);
    const get = (path: string) => service.request("GET", path, { headers: { cookie } });
    const postConfig = (body: Record<string, unknown>) => service.request("POST", "/v1/admin/config", { headers: { cookie }, body });

    assert.equal((await get("/v1/admin/metrics")).status, 200);
    assert.equal((await postConfig({ adminReportsOff: true })).status, 200);

    for (const path of ["/v1/admin/metrics", "/v1/admin/providers", "/v1/admin/funnel", "/v1/admin/funnel/refused", "/v1/admin/people", "/v1/admin/people/plan-week", "/v1/admin/requests", "/v1/admin/queries", "/v1/admin/customer-supplier-cost.json?since=1&until=2"]) {
      const response = await get(path);
      assert.equal(response.status, 503, path);
      assert.equal(await errorCode(response), "admin_reports_off", path);
    }
    const dashboard = await get("/admin");
    assert.equal(dashboard.status, 503);
    assert.equal(await errorCode(dashboard), "admin_reports_off");
    // The Tools tab (grants and emails) is control, not a report: it stays up under the switch.
    assert.equal((await get("/admin?view=tools")).status, 200);
    // ENG-1197: the light supplier-cost rollup read is not a heavy report: it stays up under the switch.
    const daily = await get("/v1/admin/supplier-cost-daily.json?since=1&until=2");
    assert.equal(daily.status, 200);
    const body = (await daily.json()) as { source: string; rows: unknown[]; coverage: { keepDays: number } };
    assert.equal(body.source, "supplier_cost_daily");
    assert.deepEqual(body.rows, []);
    assert.equal(body.coverage.keepDays, 60);

    assert.equal((await get("/v1/admin/config")).status, 200);
    assert.equal((await postConfig({ adminReportsOff: null })).status, 200);
    assert.equal((await get("/v1/admin/metrics")).status, 200);
  });
});
